// 数据目录单实例锁。
//
// 同一个 data 目录同时只能有一个复刻工坊在跑（换端口、换路径写法、直接用 node 启动都一样），
// 否则两个实例都会 resumeAll，同一段视频会被提交、扣费两次。
//
// 锁文件 data/.instance.lock 用 open(wx) 原子创建，内容见 lockBody()。已经存在时判断它是否失效：
//   1. 锁里记的端口、或这次请求的端口上，有同一个 data 目录的复刻工坊在响应 → 在运行，不接管；
//   2. 锁里的 pid 不存在，或者是别的程序（pid 被复用）→ 失效；
//   3. pid 是活着的复刻工坊、或者读不出它是什么程序 → 当作在运行（宁可不接管）。
//   内容为空或损坏（写锁时断电、崩溃）：刚建好还没写完时先等一会儿；超过 LOCK_GRACE_MS 还读不出来，
//   就用能拿到的信息（残缺内容里的 pid/端口、这次请求的端口）按上面的规则判断。
//
// 接管失效锁要先拿闸门 .instance.lock.claim（open wx，同一时刻只有一个进程拿得到），
// 拿到后再读一遍锁，确认还是刚才判断为失效的那一份，才把它挪走并重新 open(wx)。
// 这样两个进程同时发现同一份失效锁时，只有一个能接管，也不会把别人刚建好的新锁删掉。
// 闸门本身也可能残留（持有者恰好在拿着它的几毫秒里被杀）：持有者已死、或超时且不是活着的复刻工坊，
// 就算过期；清过期闸门要先抢“接替闸门”，同时发现的进程只有一个能清（见 takeGate）。
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, ensureDir, sleep } from './util.mjs';

const LOCK_GRACE_MS = 3000; // 空锁/坏锁比这新：可能是别的进程刚建好、还没写完内容
const PID_REUSE_SLACK_MS = 2000; // 进程创建时间晚于锁最后写入时间这么多：pid 是后来被复用的
const CLAIM_GRACE_MS = 3000; // 空的或坏的闸门比这旧：持有者没写完内容就没了
const CLAIM_STALE_MS = 10000; // 闸门比这旧、持有者又不是活着的复刻工坊：过期
const CLAIM_MAX_MS = 60000; // 闸门比这旧、看不出持有者是什么：也算过期（正常只拿几毫秒）
const MAX_GATE_DEPTH = 2; // 接替闸门最多再套几层
const ACQUIRE_TIMEOUT_MS = 15000;
const SERVER_RE = /server[\\/]index\.mjs/i;
const RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']); // Windows 上文件正被删除或被杀毒软件占用

export function canonicalPath(p) {
  const abs = path.resolve(String(p || ''));
  let real = abs;
  try { real = fs.realpathSync.native(abs); } catch {}
  return process.platform === 'win32' ? real.replace(/\\/g, '/').toLowerCase().replace(/\/$/, '') : real;
}

const lockBody = (lock, ready) => JSON.stringify({
  pid: process.pid, port: lock.port, ready, dataDir: lock.dataDir, cwd: process.cwd(),
  execPath: process.execPath, startedAt: new Date().toISOString(), nonce: lock.nonce,
});

async function statusAt(port) {
  if (!(port > 0)) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(700) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** 进程信息：{ found, name, cmd, createdMs }；查不了返回 null。 */
function processInfo(pid) {
  if (process.platform === 'win32') {
    const ps = '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
      + `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; `
      + 'if ($p) { $c = 0; if ($p.CreationDate) { $c = ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds() }; '
      + '[Console]::Out.Write((ConvertTo-Json -Compress -InputObject @{ name = $p.Name; cmd = $p.CommandLine; created = $c })) } '
      + "else { [Console]::Out.Write('null') }";
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    if (r.status !== 0) return null;
    try {
      const j = JSON.parse(String(r.stdout || '').trim());
      return j ? { found: true, name: String(j.name || ''), cmd: String(j.cmd || ''), createdMs: Number(j.created) || 0 } : { found: false };
    } catch { return null; }
  }
  try {
    return { found: true, name: '', cmd: fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim(), createdMs: 0 };
  } catch {}
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  return r.status === 0 && r.stdout.trim() ? { found: true, name: '', cmd: r.stdout.trim(), createdMs: 0 } : null;
}

/**
 * 锁（或闸门）持有者现在的状态：'dead' 不在了 | 'other' 是别的程序 | 'ours' 是复刻工坊 | 'unknown' 活着但看不出是什么。
 * writtenMs：文件最后写入时间，真正的持有者一定在这之前就启动了。
 */
function holderState(pid, writtenMs, execPath) {
  if (pid === process.pid) return 'other'; // 我们自己还没拿到，记的却是我们的 pid：pid 被复用了
  if (!pidAlive(pid)) return 'dead';
  const info = processInfo(pid);
  if (!info) return 'unknown';
  // 刚才还活着、查的时候没了：多半是刚退出。按“看不出”处理，不在这一刻抢锁。
  if (!info.found) return 'unknown';
  if (info.createdMs && writtenMs && info.createdMs > writtenMs + PID_REUSE_SLACK_MS) return 'other';
  const exe = path.basename(String(execPath || process.execPath)).toLowerCase();
  if (info.name && exe && info.name.toLowerCase() !== exe) return 'other';
  if (!info.cmd) return 'unknown';
  return SERVER_RE.test(info.cmd) ? 'ours' : 'other';
}

/** 读文件和它的身份（内容 + 文件号 + 修改时间 + 大小），用来确认“还是刚才那一份”。不存在返回 null。 */
async function snapshot(file) {
  try {
    const raw = await fsp.readFile(file, 'utf8');
    const st = await fsp.stat(file, { bigint: true });
    return { raw, mtimeMs: Number(st.mtimeMs), id: `${st.ino}|${st.mtimeNs}|${st.size}|${raw}` };
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    if (RETRY_CODES.has(e.code)) return undefined;
    throw e;
  }
}

/** 解析锁内容；写到一半的 JSON 尽量捞出 pid 和端口（数字后面必须跟着 , 或 }，避免捞到截断的数字）。 */
function parseLock(raw) {
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object' && Number(j.pid) > 0) return { ...j, pid: Number(j.pid), port: Number(j.port) || 0, complete: true };
  } catch {}
  const num = (k) => Number(String(raw).match(new RegExp(`"${k}"\\s*:\\s*(\\d+)\\s*[,}]`))?.[1]) || 0;
  return { pid: num('pid'), port: num('port'), complete: false };
}

/** 判断已有的锁：{ verdict: 'busy' | 'wait' | 'stale', port, starting } */
async function judgeLock(snap, requestedPort, dataDir) {
  const info = parseLock(snap.raw);
  if (!info.complete && Date.now() - snap.mtimeMs < LOCK_GRACE_MS) return { verdict: 'wait' };
  const sameData = (s) => typeof s?.dataDir === 'string' && canonicalPath(s.dataDir) === dataDir;
  const statuses = new Map();
  for (const p of new Set([info.port, requestedPort].filter((n) => n > 0))) {
    const s = await statusAt(p);
    if (sameData(s)) return { verdict: 'busy', port: p };
    statuses.set(p, s);
  }
  // 读不出 pid：两个端口上都没有同一 data 目录的复刻工坊，锁又已经坏了这么久，只能是残留。
  if (!info.pid) return { verdict: 'stale', port: info.port || requestedPort };
  // 持有者说它已经在这个端口上监听，这个端口上却是别的服务：它不是真正的持有者。
  if (info.complete && info.ready === true && statuses.get(info.port)) return { verdict: 'stale', port: info.port };
  const state = holderState(info.pid, snap.mtimeMs, info.execPath);
  if (state === 'dead' || state === 'other') return { verdict: 'stale', port: info.port || requestedPort };
  return { verdict: 'busy', port: info.port || requestedPort, starting: info.ready !== true };
}

/** 改名；Windows 上目标文件正被别的进程读着时会短暂报 EPERM/EBUSY，等一下重试。 */
async function renameRetry(from, to, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await fsp.rename(from, to); } catch (e) {
      if (!RETRY_CODES.has(e.code) || Date.now() > deadline) throw e;
      await sleep(20);
    }
  }
}
function renameRetrySync(from, to, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return fs.renameSync(from, to); } catch (e) {
      if (!RETRY_CODES.has(e.code) || Date.now() > deadline) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** open(wx) 并写入内容；写失败时删掉半成品，免得留下空锁。 */
async function writeExclusive(file, body) {
  const fh = await fsp.open(file, 'wx');
  try {
    await fh.writeFile(body, 'utf8');
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(file, { force: true }).catch(() => {});
    throw e;
  }
  await fh.close();
}

/**
 * 测试钩子：只有设置了 REMAKE_TEST_LOCK_HOOK（一个目录）且 REMAKE_TEST_LOCK_HOOK_POINTS 含这个点时才生效。
 * 到这个点先写一个标记文件 <点>.<pid>，再等测试放行（出现 go.<点> 或只放行这个进程的 go.<点>.<pid>），
 * 用来稳定复现两个进程的竞态。
 */
async function testHook(point) {
  const dir = process.env.REMAKE_TEST_LOCK_HOOK;
  if (!dir || !String(process.env.REMAKE_TEST_LOCK_HOOK_POINTS || '').split(',').includes(point)) return;
  await fsp.writeFile(path.join(dir, `${point}.${process.pid}`), '');
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    for (const go of [`go.${point}`, `go.${point}.${process.pid}`]) {
      try { await fsp.access(path.join(dir, go)); return; } catch {}
    }
    await sleep(20);
  }
}

/**
 * 闸门是否已过期（持有者在拿着闸门的几毫秒里被杀、断电，闸门就会一直留着）：
 * - 持有者 pid 已经不在 → 过期；
 * - 内容为空或损坏，且超过 CLAIM_GRACE_MS → 过期（持有者没来得及写内容就没了）；
 * - 超过 CLAIM_STALE_MS，且持有者不是活着的复刻工坊（pid 被复用）→ 过期；
 * - 超过 CLAIM_MAX_MS，且看不出持有者是什么 → 过期（正常拿闸门只要几毫秒）。
 * 持有者是活着的复刻工坊时不算过期。
 */
function gateExpired(snap) {
  const age = Date.now() - snap.mtimeMs;
  let info = null;
  try { info = JSON.parse(snap.raw); } catch {}
  const pid = Number(info?.pid) || 0;
  if (!(pid > 0)) return age > CLAIM_GRACE_MS;
  if (pid === process.pid || !pidAlive(pid)) return true;
  if (age < CLAIM_STALE_MS) return false;
  const state = holderState(pid, snap.mtimeMs, info.execPath);
  return state === 'dead' || state === 'other' || (state === 'unknown' && age > CLAIM_MAX_MS);
}

/**
 * 拿闸门；有别的进程正拿着时返回 null。
 * 闸门过期时不能直接删：两个进程同时发现时，后删的那个可能删掉前一个刚建好的新闸门。
 * 所以先抢一个以“这份过期闸门的身份”命名的接替闸门（同一份过期闸门只有一个进程抢得到），
 * 抢到后确认闸门还是那一份，再删掉它、重新建自己的。接替闸门本身也可能过期，按同样办法再接替一层。
 */
async function takeGate(gate, depth = 0) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const nonce = randomBytes(8).toString('hex');
    try {
      await writeExclusive(gate, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), execPath: process.execPath, nonce }));
      return { file: gate, nonce };
    } catch (e) {
      if (RETRY_CODES.has(e.code)) return null;
      if (e.code !== 'EEXIST') throw e;
    }
    if (depth >= MAX_GATE_DEPTH) return null;
    const stale = await snapshot(gate);
    if (stale === null) continue; // 刚被释放，再抢一次
    if (!stale || !gateExpired(stale)) return null;
    await testHook('claim-stale');
    const heir = await takeGate(`${gate}.${createHash('sha1').update(stale.id).digest('hex').slice(0, 12)}`, depth + 1);
    if (!heir) return null;
    try {
      const now = await snapshot(gate);
      if (now !== null) {
        if (!now || now.id !== stale.id) return null; // 别人已经清掉并重新拿了闸门
        const expired = `${gate}.expired.${process.pid}.${Date.now()}`;
        try { await renameRetry(gate, expired, 2000); } catch { return null; }
        await fsp.rm(expired, { force: true }).catch(() => {});
      }
    } finally {
      await releaseGate(heir);
    }
    // 过期闸门已清掉，回到开头重新抢（和刚到的进程公平竞争，open wx 只有一个能成功）
  }
  return null;
}

/** 只删自己的闸门（内容里的 nonce 对得上）。 */
async function releaseGate(g) {
  try {
    if (JSON.parse(await fsp.readFile(g.file, 'utf8')).nonce !== g.nonce) return;
    const gone = `${g.file}.done.${process.pid}.${Date.now()}`;
    await renameRetry(g.file, gone, 2000);
    await fsp.rm(gone, { force: true });
  } catch {}
}

/** 经闸门接管已判定失效的锁：'owned' 接管成功 | 'busy' 闸门被占 | 'changed' 判断之后锁已经变了。 */
async function takeOver(lock, judged) {
  const gate = await takeGate(`${lock.lockFile}.claim`);
  if (!gate) return 'busy';
  try {
    const latest = await snapshot(lock.lockFile);
    if (!latest || latest.id !== judged.id) return 'changed';
    await testHook('gated');
    const aside = `${lock.lockFile}.stale.${process.pid}.${Date.now()}`;
    await renameRetry(lock.lockFile, aside, 2000); // Windows 上直接删会让文件名在别人读完前一直被占着，先改名
    await fsp.rm(aside, { force: true }).catch(() => {});
    try {
      await writeExclusive(lock.lockFile, lockBody(lock, false));
      return 'owned';
    } catch (e) {
      if (e.code === 'EEXIST' || RETRY_CODES.has(e.code)) return 'changed';
      throw e;
    }
  } catch (e) {
    if (e.code === 'ENOENT' || RETRY_CODES.has(e.code)) return 'changed';
    throw e;
  } finally {
    await releaseGate(gate);
  }
}

function busyError(port, starting) {
  const err = new Error(starting ? '复刻工坊已经在运行了（正在启动），请使用已有窗口。' : '复刻工坊已经在运行了（同一个 data 目录只能启动一个实例），请使用已有窗口。');
  err.existingPort = port;
  err.lockBusy = true;
  return err;
}

function releaseLock(lock) {
  if (lock.released) return;
  lock.released = true;
  try {
    if (JSON.parse(fs.readFileSync(lock.lockFile, 'utf8')).nonce !== lock.nonce) return;
  } catch { return; }
  const aside = `${lock.lockFile}.released.${process.pid}.${Date.now()}`;
  try {
    renameRetrySync(lock.lockFile, aside);
    fs.rmSync(aside, { force: true });
  } catch {
    try { fs.rmSync(lock.lockFile, { force: true }); } catch {}
  }
}

/** 拿数据目录锁。拿不到（已有实例）时抛出带 existingPort 的错误。 */
export async function acquireDataLock(port) {
  await ensureDir(DATA_DIR);
  const dataDir = canonicalPath(DATA_DIR);
  const lock = { lockFile: path.join(dataDir, '.instance.lock'), dataDir, port, nonce: randomBytes(8).toString('hex'), released: false };
  lock.release = () => releaseLock(lock);
  const deadline = Date.now() + ACQUIRE_TIMEOUT_MS;
  let lastPort = port;
  while (Date.now() < deadline) {
    try {
      await writeExclusive(lock.lockFile, lockBody(lock, false));
      return lock;
    } catch (e) {
      if (RETRY_CODES.has(e.code)) { await sleep(100); continue; }
      if (e.code !== 'EEXIST') throw e;
    }
    const snap = await snapshot(lock.lockFile);
    if (!snap) { await sleep(snap === undefined ? 100 : 0); continue; }
    const v = await judgeLock(snap, port, dataDir);
    if (v.verdict === 'busy') throw busyError(v.port, v.starting);
    if (v.verdict === 'wait') { await sleep(100); continue; }
    lastPort = v.port || lastPort;
    await testHook('stale');
    const r = await takeOver(lock, snap);
    if (r === 'owned') return lock;
    // 闸门被别的活进程拿着：它正在接管，会成为运行中的那一份。
    if (r === 'busy') throw busyError(lastPort, true);
    // 'changed'：判断之后锁换了内容（被别人接管或释放了），重新判断。
  }
  throw busyError(lastPort, true);
}

/** listen 成功后把实际端口写进锁（原子替换），二次启动才会打开正确的网址。 */
export async function updateDataLock(lock, port) {
  if (!lock) return;
  lock.port = port;
  const tmp = `${lock.lockFile}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, lockBody(lock, true), 'utf8');
  try {
    await renameRetry(tmp, lock.lockFile);
  } catch (e) {
    // 锁仍是我们的（只是端口没写进去），服务照常运行；二次启动时会按请求端口找。
    await fsp.rm(tmp, { force: true }).catch(() => {});
    console.warn(`更新实例锁失败：${e.message}`);
  }
}
