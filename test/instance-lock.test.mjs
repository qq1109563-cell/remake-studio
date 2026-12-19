import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const T = { timeout: 90000 }; // 每条测试的总超时：失败时报错，不卡住整个 npm test
const temp = () => fs.mkdtemp(path.join(os.tmpdir(), 'remake-lock-test-'));
const port = () => new Promise((resolve, reject) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const lockPath = (d) => path.join(d, '.instance.lock');
const DEAD_PID = 2147483647;
const DONE = /已启动|已经在运行|锁文件无效|启动失败/;
const children = new Set();
test.after(() => { for (const c of children) c.kill(); });

function spawnServer(data, p, env = {}) {
  const child = spawn(process.execPath, ['server/index.mjs'], { cwd: root, env: { ...process.env, REMAKE_DATA: data, PORT: String(p), OPEN_BROWSER: '0', REMAKE_TEST_SIGNAL: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let out = '';
  child.stdout.on('data', (b) => { out += b; });
  child.stderr.on('data', (b) => { out += b; });
  return { child, get out() { return out; } };
}
async function until(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return; await delay(20); }
  throw new Error(`等待超时：${what}`);
}
/** 启动并等到它打印“已启动”或“已经在运行”。 */
async function start(data, p, env) {
  const s = spawnServer(data, p, env);
  await until(() => DONE.test(s.out) || s.child.exitCode !== null, 20000, `启动输出\n${s.out}`);
  return s;
}
async function stop(c) {
  if (!c || c.child.exitCode !== null) return;
  const exited = new Promise((r) => c.child.once('exit', r));
  c.child.kill();
  await Promise.race([exited, delay(3000)]);
}
const exitOf = (c, timeoutMs = 10000) => new Promise((resolve) => {
  if (c.child.exitCode !== null) return resolve(c.child.exitCode);
  const t = setTimeout(() => { c.child.kill(); resolve('killed'); }, timeoutMs);
  c.child.once('exit', (code) => { clearTimeout(t); resolve(code); });
});
/** 启动并等它表态；拿到锁的那一份确认能响应，但先不关（等所有并发进程都表态后再关）。 */
async function launch(data, p, env) {
  const s = spawnServer(data, p, env);
  await until(() => DONE.test(s.out) || s.child.exitCode !== null, 40000, `启动输出\n${s.out}`);
  let started = false;
  if (/已启动/.test(s.out)) {
    const url = `http://127.0.0.1:${s.out.match(/127\.0\.0\.1:(\d+)/)[1]}/api/status`;
    started = await until(async () => { try { return (await fetch(url)).ok; } catch { return false; } }, 10000, url).then(() => true, () => false);
  } else await exitOf(s);
  return Object.assign(s, { started });
}
/** 走关窗路径关掉拿到锁的实例，返回退出码。 */
async function closeWindow(s) {
  if (s.child.exitCode !== null) return s.child.exitCode;
  if (process.platform === 'win32') s.child.send('close-window'); else s.child.kill('SIGTERM');
  return exitOf(s);
}
async function writeLock(d, content, ageMs = 0) {
  await fs.mkdir(d, { recursive: true });
  await fs.writeFile(lockPath(d), content);
  if (ageMs) { const t = new Date(Date.now() - ageMs); await fs.utimes(lockPath(d), t, t); }
}
const assertStarted = (s) => { assert.match(s.out, /复刻工坊已启动/, s.out); assert.doesNotMatch(s.out, /已经在运行|锁文件无效/, s.out); };
const assertRefused = (s) => { assert.match(s.out, /已经在运行/, s.out); assert.doesNotMatch(s.out, /已启动/, s.out); };
/** 假装成复刻工坊的活进程：命令行里有 server/index.mjs，但不监听任何端口。 */
async function fakeServerProcess() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-lock-fake-'));
  await fs.mkdir(path.join(dir, 'server'));
  await fs.writeFile(path.join(dir, 'server', 'index.mjs'), 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [path.join(dir, 'server', 'index.mjs')], { stdio: 'ignore' });
  children.add(child);
  await delay(300);
  return { child, cleanup: async () => { child.kill(); await delay(200); await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); } };
}

test('实例锁：同 data 同端口二次启动退出且不打印已启动', T, async () => { const d = await temp(); const p = await port(); const a = await start(d, p); try { const b = await start(d, p); assertRefused(b); await stop(b); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：同 data 不同端口二次启动退出且不监听新端口', T, async () => { const d = await temp(); const p = await port(); const q = await port(); const a = await start(d, p); try { const b = await start(d, q); assertRefused(b); await stop(b); await assert.rejects(fetch(`http://127.0.0.1:${q}/api/status`)); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：锁中 pid 是无关存活进程时可以接管', T, async () => { const d = await temp(); const p = await port(); const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)']); children.add(sleeper); await delay(200); await writeLock(d, JSON.stringify({ pid: sleeper.pid, port: p, dataDir: d, cwd: root, execPath: process.execPath })); const a = await start(d, p); try { assertStarted(a); } finally { await stop(a); sleeper.kill(); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：请求端口被其它程序占用时锁最终记录实际端口', T, async () => { const d = await temp(); const occupied = http.createServer((_, r) => r.end('OTHER')); await new Promise((r) => occupied.listen(0, '127.0.0.1', r)); const requested = occupied.address().port; const a = await start(d, requested); try { const lock = JSON.parse(await fs.readFile(lockPath(d), 'utf8')); assert.notEqual(lock.port, requested); assert.equal(lock.ready, true); assert.match(a.out, new RegExp(`127\\.0\\.0\\.1:${lock.port}`)); } finally { await stop(a); occupied.close(); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：锁释放后新实例可接管', T, async () => { const d = await temp(); const p = await port(); const a = await start(d, p); await stop(a); const b = await start(d, p); try { assertStarted(b); } finally { await stop(b); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：SIGHUP/关闭信号后锁消失并可重新启动', T, async () => { const d = await temp(); const p = await port(); const a = await start(d, p); try { if (process.platform === 'win32') a.child.send('close-window'); else a.child.kill('SIGHUP'); await exitOf(a); await assert.rejects(fs.access(lockPath(d)), 'lock remains'); const b = await start(d, p); assertStarted(b); await stop(b); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); } });
test('实例锁：同一目录的大小写、斜杠和末尾分隔符变体仍拦截双开', T, async () => {
  const d = await temp(); const p = await port(); const variants = process.platform === 'win32'
    ? [`${d.toUpperCase()}\\`, d.replaceAll('\\', '/'), d.toLowerCase(), `${d.replaceAll('\\', '/')}/`, realpathSync.native(d)]
    : [`${d}/`, d.replaceAll('\\', '/')];
  const a = await start(d, p);
  try {
    for (const variant of variants) {
      const b = await start(variant, await port());
      assertRefused(b);
      await stop(b);
    }
  } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：死锁并发 20 次仅一个进程取得锁并监听', T, async () => {
  const d = await temp(); const p = await port();
  await writeLock(d, JSON.stringify({ pid: DEAD_PID, port: p, dataDir: d, cwd: root, execPath: process.execPath }));
  // 拿到锁的实例一直开着，直到 20 个都表态：任何第二个“已启动”都是真正的双开。
  const launched = await Promise.all(Array.from({ length: 20 }, () => launch(d, p)));
  const log = () => launched.map((item) => item.out).join('\n');
  try {
    assert.equal(launched.filter((item) => /复刻工坊已启动/.test(item.out)).length, 1, log());
    assert.equal(launched.filter((item) => item.started).length, 1, log());
    assert.ok(launched.every((item) => /已启动|已经在运行/.test(item.out)), log());
    for (const item of launched) assert.equal(await closeWindow(item), 0, log());
  } finally { for (const item of launched) await stop(item); await fs.rm(d, { recursive: true, force: true }); }
});

// ---- 空锁、坏锁：写锁时断电或崩溃留下的 ----
test('实例锁：空锁文件（旧的）可以接管', T, async () => {
  const d = await temp(); const p = await port();
  await writeLock(d, '', 60000);
  const a = await start(d, p);
  try {
    assertStarted(a);
    assert.equal(JSON.parse(await fs.readFile(lockPath(d), 'utf8')).pid, a.child.pid);
  } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：刚留下的空锁等过宽限期后也能接管，不会一直报锁无效', T, async () => {
  const d = await temp(); const p = await port();
  await writeLock(d, '');
  const a = await start(d, p);
  try { assertStarted(a); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
for (const [name, content] of [
  ['乱码', '\u0000\u0007garbage�锁'],
  ['半截 JSON（pid 已死）', `{"pid":${DEAD_PID},"port":`],
  ['半截 JSON（只有开头）', '{"pid":'],
  ['半截 JSON（pid 数字被截断）', '{"pid":12'],
  ['JSON 但没有 pid', '{"port":{PORT}}'], // 端口用测试自己的空闲端口，不碰本机别的服务
  ['null', 'null'],
]) {
  test(`实例锁：坏锁（${name}）可以接管`, T, async () => {
    const d = await temp(); const p = await port();
    await writeLock(d, content.replaceAll('{PORT}', String(p)), 60000);
    const a = await start(d, p);
    try { assertStarted(a); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
  });
}
test('实例锁：坏锁但同一 data 的实例正在请求端口上运行时不接管', T, async () => {
  const d = await temp(); const p = await port();
  const a = await start(d, p);
  try {
    assertStarted(a);
    await writeLock(d, 'garbage', 60000);
    const b = await start(d, p);
    assertRefused(b);
    await stop(b);
    assert.ok((await fetch(`http://127.0.0.1:${p}/api/status`)).ok);
  } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：锁中 pid 是活着的复刻工坊（还没监听）时不接管', T, async () => {
  const d = await temp(); const p = await port();
  const fake = await fakeServerProcess();
  try {
    await writeLock(d, JSON.stringify({ pid: fake.child.pid, port: p, ready: false, dataDir: d, cwd: root, execPath: process.execPath }));
    const b = await start(d, p);
    assertRefused(b);
    await stop(b);
    assert.equal(JSON.parse(await fs.readFile(lockPath(d), 'utf8')).pid, fake.child.pid);
  } finally { await fake.cleanup(); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：锁里的 pid 被别的 node server/index.mjs 进程复用（进程比锁新）时可以接管', { ...T, skip: process.platform !== 'win32' && '进程创建时间目前只在 Windows 上读取' }, async () => {
  const d = await temp(); const p = await port();
  const fake = await fakeServerProcess();
  try {
    // 锁最后写入是 1 分钟前，这个进程刚启动：它不可能是写锁的那个进程，只是复用了 pid（比如本机别的 node 服务）
    await writeLock(d, JSON.stringify({ pid: fake.child.pid, port: p, ready: true, dataDir: d, execPath: process.execPath }), 60000);
    const a = await start(d, p);
    try { assertStarted(a); } finally { await stop(a); }
  } finally { await fake.cleanup(); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：半截锁里的 pid 是活着的复刻工坊时不接管', T, async () => {
  const d = await temp(); const p = await port();
  const fake = await fakeServerProcess();
  try {
    await writeLock(d, `{"pid":${fake.child.pid},"port":${p},"rea`);
    const b = await start(d, p);
    assertRefused(b);
    await stop(b);
  } finally { await fake.cleanup(); await fs.rm(d, { recursive: true, force: true }); }
});

// ---- 用测试钩子稳定复现竞态：删掉 .claim 闸门或闸门内复核时，下面的测试会失败 ----
async function hookDir() { return fs.mkdtemp(path.join(os.tmpdir(), 'remake-lock-hook-')); }
const hookEnv = (dir, points) => ({ REMAKE_TEST_LOCK_HOOK: dir, REMAKE_TEST_LOCK_HOOK_POINTS: points });
const markers = async (dir, point) => (await fs.readdir(dir)).filter((f) => f.startsWith(`${point}.`));
const release = (dir, point) => fs.writeFile(path.join(dir, `go.${point}`), '');

test('实例锁竞态：两个进程同时判定同一份死锁失效，只有一个能进入接管（.claim 闸门）', T, async () => {
  const d = await temp(); const p = await port(); const h = await hookDir();
  await writeLock(d, JSON.stringify({ pid: DEAD_PID, port: p, dataDir: d, execPath: process.execPath }));
  const env = hookEnv(h, 'stale,gated');
  const a = spawnServer(d, p, env); const b = spawnServer(d, p, env);
  try {
    // 两个都判定锁失效、停在拿闸门之前
    await until(async () => (await markers(h, 'stale')).length === 2, 20000, '两个进程都判定锁失效');
    await release(h, 'stale');
    // 放行后给足时间：有闸门时只有一个能进入接管，另一个拿不到闸门直接报“已经在运行”
    await until(() => /已经在运行/.test(a.out) || /已经在运行/.test(b.out), 10000, `一个进程被闸门挡住\n${a.out}\n${b.out}`).catch(() => {});
    await delay(500);
    assert.equal((await markers(h, 'gated')).length, 1, `同时进入接管的进程数\n${a.out}\n${b.out}`);
    await release(h, 'gated');
    await until(() => [a, b].every((s) => DONE.test(s.out) || s.child.exitCode !== null), 20000, `两个都表态\n${a.out}\n${b.out}`);
    assert.equal([a, b].filter((s) => /复刻工坊已启动/.test(s.out)).length, 1, `${a.out}\n${b.out}`);
  } finally {
    await release(h, 'stale').catch(() => {}); await release(h, 'gated').catch(() => {});
    await stop(a); await stop(b);
    await fs.rm(d, { recursive: true, force: true }); await fs.rm(h, { recursive: true, force: true });
  }
});

test('实例锁竞态：判定失效后锁已被别人接管，拿到闸门复核时发现并退出（闸门内复核）', T, async () => {
  const d = await temp(); const p = await port(); const h = await hookDir();
  await writeLock(d, JSON.stringify({ pid: DEAD_PID, port: p, dataDir: d, execPath: process.execPath }));
  // A 判定锁失效后停住；这期间 B 正常接管并启动
  const a = spawnServer(d, p, hookEnv(h, 'stale'));
  let b;
  try {
    await until(async () => (await markers(h, 'stale')).length === 1, 20000, 'A 判定锁失效');
    b = await start(d, p);
    assertStarted(b);
    const owner = JSON.parse(await fs.readFile(lockPath(d), 'utf8'));
    assert.equal(owner.pid, b.child.pid);
    // 放行 A：它拿到闸门后必须发现锁已经换了主人，不能把 B 的锁挪走
    await release(h, 'stale');
    await until(() => DONE.test(a.out) || a.child.exitCode !== null, 20000, `A 表态\n${a.out}`);
    assertRefused(a);
    assert.equal(JSON.parse(await fs.readFile(lockPath(d), 'utf8')).pid, b.child.pid);
    assert.ok((await fetch(`http://127.0.0.1:${p}/api/status`)).ok);
  } finally {
    await release(h, 'stale').catch(() => {});
    await stop(a); await stop(b);
    await fs.rm(d, { recursive: true, force: true }); await fs.rm(h, { recursive: true, force: true });
  }
});

// ---- 残留的 .claim 闸门：持有者恰好在拿着闸门时被杀留下的 ----
const claimPath = (d) => `${lockPath(d)}.claim`;
async function writeClaim(d, content, ageMs = 0) {
  await fs.writeFile(claimPath(d), content);
  if (ageMs) { const t = new Date(Date.now() - ageMs); await fs.utimes(claimPath(d), t, t); }
}
const deadLock = (d, p) => writeLock(d, JSON.stringify({ pid: DEAD_PID, port: p, dataDir: d, execPath: process.execPath }), 60000);
const leftovers = async (d) => (await fs.readdir(d)).filter((f) => f.startsWith('.instance.lock.'));

test('实例锁：残留 .claim（持有者 pid 已死）可以清掉并接管', T, async () => {
  const d = await temp(); const p = await port();
  await deadLock(d, p);
  await writeClaim(d, JSON.stringify({ pid: DEAD_PID, at: new Date().toISOString(), execPath: process.execPath }));
  const a = await start(d, p);
  try {
    assertStarted(a);
    assert.deepEqual(await leftovers(d), []);
  } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：残留空 .claim（旧版本留下的）超过宽限期可以接管', T, async () => {
  const d = await temp(); const p = await port();
  await deadLock(d, p);
  await writeClaim(d, '', 60000);
  const a = await start(d, p);
  try { assertStarted(a); assert.deepEqual(await leftovers(d), []); } finally { await stop(a); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：残留 .claim 的 pid 被无关进程复用、且已超时，可以接管', T, async () => {
  const d = await temp(); const p = await port();
  const sleeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},30000)']); children.add(sleeper); await delay(200);
  try {
    await deadLock(d, p);
    await writeClaim(d, JSON.stringify({ pid: sleeper.pid, at: new Date().toISOString(), execPath: process.execPath }), 20000);
    const a = await start(d, p);
    try { assertStarted(a); } finally { await stop(a); }
  } finally { sleeper.kill(); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：.claim 由活着的复刻工坊拿着时不清除（刚建的和超过 10 秒的都不清）', T, async () => {
  const d = await temp(); const p = await port();
  const fake = await fakeServerProcess();
  try {
    await deadLock(d, p);
    // 闸门必须晚于持有者启动才写（真实情况就是这样），所以要真的等过 10 秒，不能改文件时间
    await writeClaim(d, JSON.stringify({ pid: fake.child.pid, at: new Date().toISOString(), execPath: process.execPath }));
    const young = await start(d, p);
    assertRefused(young);
    await stop(young);
    await delay(10500);
    const b = await start(d, p);
    assertRefused(b);
    await stop(b);
    assert.equal(JSON.parse(await fs.readFile(claimPath(d), 'utf8')).pid, fake.child.pid);
  } finally { await fake.cleanup(); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁：死锁加残留 .claim 并发 20 次仅一个进程取得锁并监听', T, async () => {
  const d = await temp(); const p = await port();
  await deadLock(d, p);
  await writeClaim(d, JSON.stringify({ pid: DEAD_PID, at: new Date().toISOString() }));
  const launched = await Promise.all(Array.from({ length: 20 }, () => launch(d, p)));
  const log = () => launched.map((item) => item.out).join('\n');
  try {
    assert.equal(launched.filter((item) => /复刻工坊已启动/.test(item.out)).length, 1, log());
    assert.equal(launched.filter((item) => item.started).length, 1, log());
    assert.ok(launched.every((item) => /已启动|已经在运行/.test(item.out)), log());
    for (const item of launched) assert.equal(await closeWindow(item), 0, log());
  } finally { for (const item of launched) await stop(item); await fs.rm(d, { recursive: true, force: true }); }
});
test('实例锁竞态：两个进程先后清同一份过期 .claim，后到的不会删掉先到的新闸门', T, async () => {
  const d = await temp(); const p = await port(); const h = await hookDir();
  await deadLock(d, p);
  await writeClaim(d, JSON.stringify({ pid: DEAD_PID, at: new Date().toISOString() }));
  const env = hookEnv(h, 'claim-stale,gated');
  const a = spawnServer(d, p, env); const b = spawnServer(d, p, env);
  try {
    // 两个都判定 .claim 过期、停在清理之前
    await until(async () => (await markers(h, 'claim-stale')).length === 2, 20000, `两个进程都判定 .claim 过期\n${a.out}\n${b.out}`);
    const [first, second] = [a, b];
    // 先放行一个：它清掉过期闸门、建好自己的闸门、复核后停在接管前
    await fs.writeFile(path.join(h, `go.claim-stale.${first.child.pid}`), '');
    await until(async () => (await markers(h, 'gated')).length === 1, 20000, `先到的进程进入接管\n${first.out}`);
    // 再放行另一个：它必须认出闸门已经换成新的，不能删掉
    await fs.writeFile(path.join(h, `go.claim-stale.${second.child.pid}`), '');
    await until(() => DONE.test(second.out) || second.child.exitCode !== null, 20000, `后到的进程表态\n${second.out}`);
    assertRefused(second);
    assert.equal((await markers(h, 'gated')).length, 1);
    assert.equal(JSON.parse(await fs.readFile(claimPath(d), 'utf8')).pid, first.child.pid);
    await release(h, 'gated');
    await until(() => DONE.test(first.out), 20000, `先到的进程启动\n${first.out}`);
    assertStarted(first);
  } finally {
    await release(h, 'claim-stale').catch(() => {}); await release(h, 'gated').catch(() => {});
    await stop(a); await stop(b);
    await fs.rm(d, { recursive: true, force: true }); await fs.rm(h, { recursive: true, force: true });
  }
});
