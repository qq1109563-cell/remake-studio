import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-billing-lifecycle-'));
process.env.REMAKE_DATA = tmp;
const store = await import('../server/lib/store.mjs');
const { createProject, getProject, readLedger, reserveBudget, spentToday, updateProject } = store;
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { confirmQuote, makeQuote, resumeAll } = await import('../server/lib/pipeline/generate.mjs');
let mode = 'failed';
let posts = 0;
const held = [];
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.method === 'POST') {
      posts++;
      if (mode === 'drop') { req.socket.destroy(); return; }
      if (mode === 'hold') { held.push(() => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ image: Buffer.from('offline').toString('base64') })); }); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `task_${posts}`, image: Buffer.from('offline').toString('base64') }));
    } else if (req.url.startsWith('/poll/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mode === 'failed' ? { status: 'failed' } : { status: 'succeeded', url: `http://127.0.0.1:${server.address().port}/missing` }));
    } else { res.writeHead(503); res.end(); }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
test.after(async () => { await new Promise((r) => server.close(r)); fs.rmSync(tmp, { recursive: true, force: true }); });
async function setup({ asyncImage = true, badTemplate = false, firstFrame = false } = {}) {
  const image = await upsertProvider({ type: 'custom-image', name: '离线首帧', config: {
    submitUrl: `${base}/image`, submitBody: badTemplate ? 'invalid' : '{}', imageB64Path: 'image', imageUrlPath: 'url',
    ...(asyncImage ? { taskIdPath: 'id', pollUrl: `${base}/poll/{{taskId}}`, statusPath: 'status', pollIntervalMs: '1' } : {}),
  }, models: [{ id: 'i', kinds: ['image'], price: 2, priceUnit: 'image' }] });
  const video = await upsertProvider({ type: 'custom-video', name: '离线视频', config: {
    submitUrl: `${base}/video`, submitBody: '{}', taskIdPath: 'id', pollUrl: `${base}/poll/{{taskId}}`, statusPath: 'status', videoUrlPath: 'url',
  }, models: [{ id: 'v', kinds: ['video'], price: 1, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, refMode: firstFrame ? 'firstFrame' : 'refs' } }] });
  const s = await loadSettings();
  await updateGeneral({ slots: { ...s.slots, image: { provider: image, model: 'i' }, video: { provider: video, model: 'v' } }, budget: { dailyLimit: 1000, unit: '元' }, concurrency: { video: 4 } });
}
async function project() {
  const p = await createProject({ mode: 'original', title: '预占生命周期' });
  await updateProject(p.id, (x) => {
    x.cast = [{ id: 'c', label: '主角', look: '新的样子' }];
    x.scenes = [{ id: 'l', label: '场景', look: '新的场景' }];
    x.shots = [{ id: 's', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], versions: [], gen: { status: 'idle' } }];
  });
  return p;
}
async function until(fn, ms = 9000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { if (await fn()) return; await new Promise((r) => setTimeout(r, 15)); }
  assert.fail('任务未完成');
}
for (const [input, job] of [['cast', (p) => p.cast[0].imageJob], ['scenes', (p) => p.scenes[0].imageJob], ['frames', (p) => p.shots[0].frameJob], ['shots', (p) => p.shots[0].gen]]) {
  test(`${input} 明确失败释放未花额度，视频首帧分别释放且无费用条目`, async () => {
    await setup({ firstFrame: input === 'shots' }); mode = 'failed';
    const p = await project(); const before = await spentToday();
    const q = await makeQuote(p.id, { [input]: [input === 'cast' ? 'c' : input === 'scenes' ? 'l' : 's'] });
    await confirmQuote(p.id, q.quoteId);
    await until(async () => job(await getProject(p.id))?.status === 'failed');
    assert.equal(await spentToday(), before);
    assert.equal((await readLedger()).reservations.filter((r) => r.projectId === p.id).length, 0);
    assert.equal((await readLedger()).entries.filter((e) => e.projectId === p.id).length, 0);
  });
}
test('图片本地模板校验失败未实际提交，立即释放预占', async () => {
  await setup({ badTemplate: true }); const p = await project(); const before = posts;
  const q = await makeQuote(p.id, { cast: ['c'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).cast[0].imageJob?.status === 'failed');
  assert.equal(posts, before);
  assert.equal((await readLedger()).reservations.filter((r) => r.projectId === p.id).length, 0);
});
test('图片请求响应丢失保留未知额度，force 视频重提不能借覆盖旧 gen 绕过上限', async () => {
  await setup(); mode = 'drop'; const p = await project();
  const q = await makeQuote(p.id, { cast: ['c'], shots: ['s'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => { const x = await getProject(p.id); return x.cast[0].imageJob?.status === 'failed' && x.shots[0].gen?.status === 'failed'; });
  assert.equal((await readLedger()).reservations.filter((r) => r.projectId === p.id).length, 2);
  const current = await spentToday();
  await updateGeneral({ budget: { dailyLimit: current + 4, unit: '元' } });
  const retry = await makeQuote(p.id, { shots: ['s'], forceResubmit: true });
  await assert.rejects(() => confirmQuote(p.id, retry.quoteId), /上限/);
  assert.equal(await spentToday(), current);
});
test('force 重提覆盖未知旧任务后，旧预占仍在，重复恢复后与新费用各计一次', async () => {
  await setup(); mode = 'drop'; const p = await project();
  const q = await makeQuote(p.id, { shots: ['s'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).shots[0].gen?.status === 'failed');
  const old = (await getProject(p.id)).shots[0].gen.reservationId;
  const retry = await makeQuote(p.id, { shots: ['s'], forceResubmit: true });
  await updateGeneral({ budget: { dailyLimit: (await spentToday()) + 5, unit: '元' } });
  await confirmQuote(p.id, retry.quoteId);
  await until(async () => (await getProject(p.id)).shots[0].gen?.status === 'failed');
  const next = (await getProject(p.id)).shots[0].gen.reservationId;
  assert.notEqual(old, next);
  for (let n = 0; n < 2; n++) await resumeAll();
  const rows = (await readLedger()).reservations.filter((r) => r.projectId === p.id);
  assert.deepEqual(rows.map((r) => r.id).sort(), [old, next].sort());
  assert.equal(rows.reduce((n, r) => n + r.amount, 0), 10);
});
test('未知任务失败后不能用提前保存的普通报价绕过强制重提保护', async () => {
  await setup(); mode = 'drop'; const p = await project();
  const first = await makeQuote(p.id, { shots: ['s'] });
  const stale = await makeQuote(p.id, { shots: ['s'] });
  await confirmQuote(p.id, first.quoteId);
  await until(async () => (await getProject(p.id)).shots[0].gen?.status === 'failed');
  const count = posts;
  await assert.rejects(() => confirmQuote(p.id, stale.quoteId), /未知|确认/);
  assert.equal(posts, count);
});
test('明确未提交的旧 gen 与未开始首帧在额度检查前释放，强制重提不被旧占位卡住', async () => {
  await setup(); mode = 'drop'; const p = await project();
  const ids = await reserveBudget({ dailyLimit: 1000, unit: '元', projectId: p.id, quoteId: 'old', items: [{ kind: 'shot', id: 's', amount: 5, unit: '元' }, { kind: 'frame', id: 's', amount: 2, unit: '元' }] });
  await updateProject(p.id, (x) => { x.shots[0].gen = { status: 'failed', submitState: 'not_submitted', reservationId: ids[0], frame: { reservationId: ids[1] } }; });
  const limit = await spentToday();
  await updateGeneral({ budget: { dailyLimit: limit, unit: '元' } });
  const q = await makeQuote(p.id, { shots: ['s'], forceResubmit: true });
  await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).shots[0].gen?.status === 'failed');
  const rows = (await readLedger()).reservations.filter((r) => r.projectId === p.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount, 5);
  assert.ok(!rows.some((r) => ids.includes(r.id)));
});
test('出图成功但下载失败继续计入上限，重启及重复清理不返还可能已花费用', async () => {
  await setup(); mode = 'download'; const p = await project();
  const before = await spentToday(); const q = await makeQuote(p.id, { cast: ['c'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).cast[0].imageJob?.status === 'failed');
  assert.equal(await spentToday(), before + 2);
  await resumeAll(); await resumeAll();
  assert.equal(await spentToday(), before + 2);
});
test('启动清理区分未提交孤儿、已花孤儿与未知旧账本；真实新进程重复启动幂等', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-orphan-restart-'));
  try {
    const day = new Date().toLocaleDateString('sv-SE');
    const rows = [
      { id: 'unused', billingState: 'reserved', amount: 3 },
      { id: 'spent', billingState: 'spent', amount: 4 },
      { id: 'unknown', billingState: 'submitting', amount: 5 },
      { id: 'legacy', amount: 6 },
    ].map((r) => ({ ...r, day, kind: 'cast', targetId: 'c', projectId: 'pj_deleted', rawAmount: r.amount, unit: '元' }));
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ entries: [], reservations: rows }));
    const code = "import { resumeAll } from './server/lib/pipeline/generate.mjs'; await resumeAll();";
    for (let n = 0; n < 2; n++) {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), env: { ...process.env, REMAKE_DATA: dir }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json')));
    assert.deepEqual(ledger.reservations.map((r) => r.id).sort(), ['legacy', 'unknown']);
    assert.equal(ledger.entries.length, 1); assert.equal(ledger.entries[0].reservationId, 'spent');
    assert.equal(ledger.entries[0].amount, 4);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('启动保留活跃图片/首帧/视频与未知预占，版本写入后中断只结算一次', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-active-restart-'));
  try {
    const day = new Date().toLocaleDateString('sv-SE');
    const rows = [
      { id: 'image', kind: 'cast', targetId: 'c', billingState: 'submitting', amount: 2 },
      { id: 'frame', kind: 'frame', targetId: 's', billingState: 'submitting', amount: 2 },
      { id: 'video', kind: 'shot', targetId: 's', billingState: 'submitted', amount: 5 },
      { id: 'version', kind: 'shot', targetId: 's2', billingState: 'spent', amount: 5 },
      { id: 'unused_image', kind: 'scene', targetId: 'l', billingState: 'reserved', amount: 2 },
    ].map((r) => ({ ...r, day, projectId: 'pj_active', rawAmount: r.amount, unit: '元' }));
    fs.mkdirSync(path.join(dir, 'projects', 'pj_active'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'projects', 'pj_active', 'project.json'), JSON.stringify({
      id: 'pj_active', output: {}, scenes: [{ id: 'l', imageJob: { status: 'queued', reservationId: 'unused_image' } }],
      cast: [{ id: 'c', imageJob: { status: 'running', reservationId: 'image' } }],
      shots: [
        { id: 's', versions: [], frameJob: { status: 'running', reservationId: 'frame' }, gen: { status: 'failed', taskId: 'v', submitState: 'running_unknown', reservationId: 'video' } },
        { id: 's2', versions: [{ id: 'v', reservationId: 'version' }], gen: { status: 'idle' } },
      ],
    }));
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ entries: [], reservations: rows }));
    for (let n = 0; n < 2; n++) {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', "import { resumeAll } from './server/lib/pipeline/generate.mjs'; await resumeAll();"], { cwd: process.cwd(), env: { ...process.env, REMAKE_DATA: dir }, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    }
    const l = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json')));
    assert.deepEqual(l.reservations.map((r) => r.id).sort(), ['frame', 'image', 'video']);
    assert.equal(l.entries.length, 1); assert.equal(l.entries[0].reservationId, 'version');
    assert.equal(l.entries[0].amount, 5);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('成功响应后图片落盘失败仍只结算一次；删除项目也不能返还已花费用', async () => {
  await setup({ asyncImage: false }); mode = 'ok'; const p = await project();
  fs.writeFileSync(path.join(tmp, 'projects', p.id, 'refs'), 'not a directory');
  const q = await makeQuote(p.id, { cast: ['c'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).cast[0].imageJob?.status === 'failed');
  await store.deleteProject(p.id); await resumeAll(); await resumeAll();
  const l = await readLedger();
  assert.equal(l.reservations.filter((r) => r.projectId === p.id).length, 0);
  assert.equal(l.entries.filter((e) => e.projectId === p.id).length, 1);
  assert.equal(l.entries.find((e) => e.projectId === p.id).amount, 2);
});
test('视频成功但下载失败保留并结算费用，重复结算不重复收费', async () => {
  await setup(); mode = 'download'; const p = await project();
  const q = await makeQuote(p.id, { shots: ['s'] }); await confirmQuote(p.id, q.quoteId);
  await until(async () => (await getProject(p.id)).shots[0].gen?.status === 'failed', 35000);
  const gen = (await getProject(p.id)).shots[0].gen;
  assert.equal(gen.submitState, 'running_unknown');
  assert.ok(gen.taskId);
  await resumeAll(); await resumeAll();
  await store.settleReservation(gen.reservationId, { projectId: p.id, kind: 'video', amount: 5, unit: '元' });
  const rows = (await readLedger()).entries.filter((e) => e.projectId === p.id);
  assert.equal(rows.length, 1); assert.equal(rows[0].amount, 5);
});
test('首帧超时保留未知费用而不提交视频，重启清理重复执行也不返还', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-frame-timeout-'));
  try {
    const code = `
      import fs from 'node:fs';
      const { createProject, getProject, readLedger, spentToday } = await import('./server/lib/store.mjs');
      const { loadSettings, updateGeneral, upsertProvider } = await import('./server/lib/settings.mjs');
      const { confirmQuote, makeQuote, resumeAll } = await import('./server/lib/pipeline/generate.mjs');
      let sent = 0, now = 0;
      Date.now = () => (now += 400000);
      globalThis.fetch = async () => { sent++; return new Response(JSON.stringify({ id: 'accepted' })); };
      const provider = await upsertProvider({ type: 'custom-image', name: 'offline', config: { submitUrl: 'http://127.0.0.1:1/image', submitBody: '{}', taskIdPath: 'id', pollUrl: 'http://127.0.0.1:1/poll' }, models: [{ id: 'i', kinds: ['image'], price: 2, priceUnit: 'image' }] });
      const settings = await loadSettings();
      await updateGeneral({ slots: { ...settings.slots, image: { provider, model: 'i' } } });
      const p = await createProject({ mode: 'original', title: 'timeout' });
      p.shots.push({ id: 's', index: 0, action: 'frame', castIds: [], versions: [] });
      const q = await makeQuote(p.id, { frames: ['s'] });
      await confirmQuote(p.id, q.quoteId);
      while ((await getProject(p.id)).shots[0].frameJob?.status !== 'failed') await new Promise((r) => setTimeout(r, 5));
      await resumeAll(); await resumeAll();
      console.log(JSON.stringify({ sent, spent: await spentToday(), ledger: await readLedger() }));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), env: { ...process.env, REMAKE_DATA: dir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const value = JSON.parse(r.stdout.trim());
    assert.equal(value.sent, 1); assert.equal(value.spent, 2);
    assert.equal(value.ledger.reservations.length, 1);
    assert.equal(value.ledger.reservations[0].billingState, 'submitting');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('新账本并发提交、明确失败释放和清理串行化，不丢额度且结算幂等', async () => {
  const p = await project();
  const ids = await reserveBudget({ dailyLimit: 1000, unit: '元', projectId: p.id, items: [{ kind: 'cast', id: 'c', amount: 2, unit: '元' }, { kind: 'frame', id: 's', amount: 2, unit: '元' }] });
  await Promise.all([store.markReservation(ids[0], 'submitting'), store.failReservation(ids[1]), store.reconcileReservations(new Set(ids))]);
  let l = await readLedger();
  assert.ok(l.reservations.some((r) => r.id === ids[0] && r.billingState === 'submitting'));
  assert.ok(!l.reservations.some((r) => r.id === ids[1]));
  await store.markReservation(ids[0], 'spent');
  await Promise.all([store.reconcileReservations(), store.settleReservation(ids[0], { projectId: p.id, kind: 'image', amount: 2, unit: '元' }), store.reconcileReservations()]);
  l = await readLedger();
  assert.equal(l.entries.filter((e) => e.reservationId === ids[0]).length, 1);
});
test('启动按旧 gen 的明确失败证据释放视频，未调用的新视频与首帧独立处理', async () => {
  const p = await project();
  const ids = await reserveBudget({ dailyLimit: 1000, unit: '元', projectId: p.id, items: [
    { kind: 'shot', id: 's', amount: 5, unit: '元' }, { kind: 'frame', id: 's', amount: 2, unit: '元' },
  ] });
  await store.markReservation(ids[0], 'submitted');
  await store.markReservation(ids[1], 'submitting');
  await updateProject(p.id, (x) => { x.shots[0].gen = { status: 'failed', submitState: 'remote_failed', reservationId: ids[0], frame: { reservationId: ids[1] } }; });
  await resumeAll(); await resumeAll();
  const rows = (await readLedger()).reservations.filter((r) => r.projectId === p.id);
  assert.deepEqual(rows.map((r) => r.id), [ids[1]], '视频已明确失败但首帧可能已花，不能一起退款');
});
test('重复恢复不能释放当前进程仍活跃的图片批次与排队首帧', async () => {
  await setup({ asyncImage: false }); mode = 'hold'; const p = await project();
  const q = await makeQuote(p.id, { cast: ['c'], scenes: ['l'], frames: ['s'] });
  await confirmQuote(p.id, q.quoteId);
  await until(() => held.length === 2);
  try {
    const before = structuredClone(await getProject(p.id));
    const disk = fs.readFileSync(path.join(tmp, 'projects', p.id, 'project.json'), 'utf8');
    const list = await store.listProjects();
    await resumeAll(); await resumeAll();
    assert.deepEqual(await getProject(p.id), before, '启动扫描不能写活跃 queued/running 数据');
    assert.equal(fs.readFileSync(path.join(tmp, 'projects', p.id, 'project.json'), 'utf8'), disk);
    assert.deepEqual(await store.listProjects(), list, '启动扫描不能改变任何项目时间和排序');
    assert.equal((await readLedger()).reservations.filter((r) => r.projectId === p.id).length, 3);
    const x = await getProject(p.id);
    assert.equal(x.scenes[0].imageJob?.status, 'queued');
    assert.equal(x.shots[0].frameJob?.status, 'running');
  } finally {
    mode = 'ok'; held.splice(0).forEach((r) => r());
    await until(async () => (await readLedger()).entries.filter((e) => e.projectId === p.id).length === 3);
  }
});
