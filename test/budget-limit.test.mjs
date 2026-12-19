import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-budget-test-'));
process.env.REMAKE_DATA = tmpDir;

const { createProject, getProject, readLedger, spentToday, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { confirmQuote, makeQuote } = await import('../server/lib/pipeline/generate.mjs');

// 本地假视频/出图厂商（可控响应：一直 running / 立即完成 / 拒绝 / 丢包）
let fakeMode = 'running';
let imageMode = 'ok';
let submitCount = 0;
const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method === 'POST' && req.url === '/image') {
      if (imageMode === 'drop') {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ b64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/submit') {
      submitCount++;
      if (fakeMode === 'reject') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad request' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `task_${submitCount}` }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/poll/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (fakeMode === 'remote_failed') {
        res.end(JSON.stringify({ status: 'failed', error: 'remote fail' }));
      } else {
        res.end(JSON.stringify({ status: 'running' }));
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
const fakePort = fakeServer.address().port;
const fakeBase = `http://127.0.0.1:${fakePort}`;

test.after(async () => {
  await new Promise((r) => fakeServer.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setupPaidProvider(pricePerSec = 1) {
  const pid = await upsertProvider({
    type: 'custom-video',
    name: 'FakePaidVideo',
    config: {
      submitUrl: `${fakeBase}/submit`,
      submitMethod: 'POST',
      submitBody: '{"prompt": "{{prompt}}", "duration": {{duration}}}',
      taskIdPath: 'id',
      pollUrl: `${fakeBase}/poll/{{taskId}}`,
      statusPath: 'status',
      doneValue: 'succeeded',
      failValue: 'failed',
      videoUrlPath: 'url',
      pollIntervalMs: '50',
    },
    models: [
      { id: 'paid-v1', label: '付费测试模型', kinds: ['video'], price: pricePerSec, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
    ],
  });
  const s = await loadSettings();
  await updateGeneral({
    slots: { ...s.slots, video: { provider: pid, model: 'paid-v1' } },
    budget: { dailyLimit: 10, unit: '元' },
    concurrency: { video: 6 },
  });
  return pid;
}

async function makeShotProject(title, seconds = 6) {
  const p = await createProject({ mode: 'original', title });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: seconds, duration: seconds, action: '测试画面', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });
  return p;
}

test('每日上限 10 元：跨项目并发两个 6 元报价，仅一个成功且不超限', async () => {
  await setupPaidProvider(1); // 6s = 6 元
  const p1 = await makeShotProject('项目1', 6);
  const p2 = await makeShotProject('项目2', 6);

  const q1 = await makeQuote(p1.id, { shots: ['s1'] });
  const q2 = await makeQuote(p2.id, { shots: ['s1'] });
  assert.equal(q1.totals['元'], 6);
  assert.equal(q2.totals['元'], 6);

  const results = await Promise.allSettled([
    confirmQuote(p1.id, q1.quoteId),
    confirmQuote(p2.id, q2.quoteId),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const bad = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, `期望仅 1 个确认成功，实际 ${ok.length}`);
  assert.equal(bad.length, 1, '期望第 2 个因超每日上限被拒绝');
  assert.match(bad[0].reason.message, /上限/);

  // 预占已持久化到 ledger.json，spentToday() 立即反映 6 元
  const spent = await spentToday();
  assert.equal(spent, 6, '预占后 spentToday 应立即为 6');
  const ledger = await readLedger();
  assert.ok((ledger.reservations || []).length >= 1, '预占应持久化到 ledger.json');
});

test('同一个 quoteId 并发双确认，只能成功一次', async () => {
  const s = await loadSettings();
  await updateGeneral({ budget: { dailyLimit: 100, unit: '元' } });
  const p = await makeShotProject('双确认测试', 6);
  const q = await makeQuote(p.id, { shots: ['s1'] });

  const results = await Promise.allSettled([
    confirmQuote(p.id, q.quoteId),
    confirmQuote(p.id, q.quoteId),
  ]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  const bad = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1, '同报价双确认只能成功一次');
  assert.equal(bad.length, 1);
});

test('视频远端明确失败释放预占，额度可供下一任务使用', async () => {
  fakeMode = 'remote_failed';
  const before = await spentToday();
  await updateGeneral({ budget: { dailyLimit: before + 10, unit: '元' } });
  const p = await makeShotProject('远端失败不释放', 6);
  const q = await makeQuote(p.id, { shots: ['s1'] });
  await confirmQuote(p.id, q.quoteId);

  // 等任务跑完并变为 failed（带 taskId）
  const deadline = Date.now() + 15000;
  let shot;
  while (Date.now() < deadline) {
    shot = (await getProject(p.id)).shots[0];
    if (shot.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(shot.gen?.status, 'failed');
  assert.ok(shot.gen?.taskId, '远端已接受任务应保留 taskId');
  const after = await spentToday();
  const own = (await readLedger()).reservations.filter((r) => r.projectId === p.id);
  assert.equal(own.length, 0, '远端明确失败应释放本任务视频预占');

  // 确认持久化在 ledger.json，模拟重启后新报价仍受限
  const ledgerOnDisk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'ledger.json'), 'utf8'));
  assert.ok(!ledgerOnDisk.reservations.some((r) => r.id === shot.gen.reservationId), '明确失败的预占应从磁盘释放');

  const pExtra = await makeShotProject('重启后再提交', 6);
  const qExtra = await makeQuote(pExtra.id, { shots: ['s1'] });
  assert.equal(qExtra.budget.over, false, '释放后下一任务不应被白占的额度拦截');
});

test('完成结算不重复记账；明确未提交失败释放预占', async () => {
  const { reserveBudget, settleReservation, releaseReservation } = await import('../server/lib/store.mjs');
  const before = await spentToday();
  const [res1, res2] = await reserveBudget({
    dailyLimit: before + 20,
    unit: '元',
    quoteId: 'q_test',
    projectId: 'pj_test',
    items: [
      { kind: 'shot', id: 's1', amount: 5, unit: '元' },
      { kind: 'shot', id: 's2', amount: 4, unit: '元' },
    ],
  });
  assert.equal(await spentToday(), before + 9);

  // res1 完成结算：总花费仍为 before + 9，不双记
  await settleReservation(res1, { projectId: 'pj_test', shotId: 's1', kind: 'video', amount: 5, rawAmount: 5, unit: '元' });
  await settleReservation(res1, { projectId: 'pj_test', shotId: 's1', kind: 'video', amount: 5, rawAmount: 5, unit: '元' });
  assert.equal(await spentToday(), before + 9, '同一预占重复结算不能双记');

  // res2 明确未提交释放：总花费降为 before + 5
  await releaseReservation(res2);
  assert.equal(await spentToday(), before + 5, '未提交释放应退回预占额度');
});

async function setupFirstFrameProviders({ videoSubmitUrl = `${fakeBase}/submit`, concurrency = 1 } = {}) {
  const vidPid = await upsertProvider({
    type: 'custom-video',
    name: 'FirstFrameVideo',
    config: {
      submitUrl: videoSubmitUrl,
      submitMethod: 'POST',
      submitBody: '{"prompt": "{{prompt}}", "duration": {{duration}}}',
      taskIdPath: 'id',
      pollUrl: `${fakeBase}/poll/{{taskId}}`,
      statusPath: 'status',
      doneValue: 'succeeded',
      failValue: 'failed',
      videoUrlPath: 'url',
    },
    models: [
      { id: 'ff-v1', label: '首帧视频', kinds: ['video'], price: 1, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' } },
    ],
  });
  const imgPid = await upsertProvider({
    type: 'custom-image',
    name: 'PaidImage',
    config: {
      submitUrl: `${fakeBase}/image`,
      submitBody: '{"prompt": "{{prompt}}"}',
      imageB64Path: 'b64',
    },
    models: [
      { id: 'img-v1', label: '付费出图', kinds: ['image'], price: 2, priceUnit: 'image' },
    ],
  });
  const s = await loadSettings();
  await updateGeneral({
    slots: { ...s.slots, video: { provider: vidPid, model: 'ff-v1' }, image: { provider: imgPid, model: 'img-v1' } },
    budget: { dailyLimit: 500, unit: '元' },
    concurrency: { video: concurrency },
  });
  return { vidPid, imgPid };
}

test('首帧模式：出队前内容变化在 ensureFrame 之前失败，同时释放视频和首帧预占不泄漏额度', async () => {
  fakeMode = 'remote_failed';
  imageMode = 'ok';
  await setupFirstFrameProviders({ concurrency: 1 });
  const before = await spentToday();

  const p = await createProject({ mode: 'original', title: '首帧预占释放测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '占位镜头', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
      { id: 's2', index: 1, start: 5, end: 11, duration: 6, action: '待改镜头', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
    ];
  });

  const q = await makeQuote(p.id, { shots: ['s1', 's2'] });
  // s1: 5 + 2 = 7, s2: 6 + 2 = 8 -> total 15
  assert.equal(q.totals['元'], 15);
  await confirmQuote(p.id, q.quoteId);

  // s1 占住唯一并发槽，立即修改 s2 使其在 ensureFrame 之前因指纹变化失败
  await updateProject(p.id, (pp) => {
    pp.shots[1].action = '已修改导致指纹失效';
  });

  const deadline = Date.now() + 15000;
  let s2;
  while (Date.now() < deadline) {
    s2 = (await getProject(p.id)).shots[1];
    if (s2.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(s2.gen?.status, 'failed');
  assert.match(s2.gen?.error || '', /已变化|重新报价/);

  const ledger = await readLedger();
  assert.ok(!ledger.reservations.some((r) => r.id === s2.gen.reservationId), 's2 视频预占应释放');
  assert.ok(!ledger.reservations.some((r) => r.id === s2.gen.frame?.reservationId), 's2 首帧预占不能泄漏');
  // s1 只消耗已画好的首帧 2 元，明确失败视频和 s2 全部退回
  assert.equal(await spentToday(), before + 2, 's1 明确失败的视频和 s2 未提交项目均释放，只计首帧');
});

test('首帧模式：已画首帧但视频本地校验未提交时，只结算首帧图并释放视频预占', async () => {
  imageMode = 'ok';
  await setupFirstFrameProviders({ videoSubmitUrl: '', concurrency: 4 });
  const before = await spentToday();

  const p = await makeShotProject('已画图视频未提交', 6);
  const q = await makeQuote(p.id, { shots: ['s1'] });
  assert.equal(q.totals['元'], 8); // 6 元视频 + 2 元首帧
  await confirmQuote(p.id, q.quoteId);

  const deadline = Date.now() + 8000;
  let shot;
  while (Date.now() < deadline) {
    shot = (await getProject(p.id)).shots[0];
    if (shot.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(shot.gen?.status, 'failed');
  assert.ok(shot.frame?.file, '首帧应该已经画好');
  assert.equal(await spentToday(), before + 2, '只应计入已画首帧 2 元，未提交视频 6 元应释放');
});

test('首帧模式：画首帧请求丢包（未知费用）时，保留首帧预占并释放未提交的视频预占', async () => {
  imageMode = 'drop';
  await setupFirstFrameProviders({ concurrency: 4 });
  const before = await spentToday();

  const p = await makeShotProject('首帧未知费用保留', 6);
  const q = await makeQuote(p.id, { shots: ['s1'] });
  assert.equal(q.totals['元'], 8); // 6 元视频 + 2 元首帧
  await confirmQuote(p.id, q.quoteId);

  const deadline = Date.now() + 8000;
  let shot;
  while (Date.now() < deadline) {
    shot = (await getProject(p.id)).shots[0];
    if (shot.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(shot.gen?.status, 'failed');
  assert.equal(await spentToday(), before + 2, '未知首帧费用 2 元应保留，未提交视频 6 元应释放');
});
