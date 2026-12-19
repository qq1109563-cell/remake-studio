import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-nodup-test-'));
process.env.REMAKE_DATA = tmpDir;

const { createProject, getProject, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { confirmQuote, makeQuote, maybeCompose, resumeAll, resumePart, resumeShot } = await import('../server/lib/pipeline/generate.mjs');

let submitMode = 'drop'; // drop | ok
let pollMode = 'running';
let postCount = 0;
let pollCount = 0;

const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method === 'POST' && req.url === '/submit') {
      postCount++;
      if (submitMode === 'drop') {
        req.socket.destroy(); // 模拟响应丢失/网络中断
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `task_${postCount}` }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/poll/')) {
      pollCount++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (pollMode === 'failed') {
        res.end(JSON.stringify({ status: 'failed', error: 'vendor rejected' }));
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
const fakeBase = `http://127.0.0.1:${fakeServer.address().port}`;

test.after(async () => {
  await new Promise((r) => fakeServer.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setupProvider() {
  const pid = await upsertProvider({
    type: 'custom-video',
    name: 'NoDupVideo',
    config: {
      submitUrl: `${fakeBase}/submit`,
      submitBody: '{"prompt": "{{prompt}}", "duration": {{duration}}}',
      taskIdPath: 'id',
      pollUrl: `${fakeBase}/poll/{{taskId}}`,
      statusPath: 'status',
      doneValue: 'succeeded',
      failValue: 'failed',
      videoUrlPath: 'url',
    },
    models: [
      { id: 'v1', label: '测试视频', kinds: ['video'], price: 1, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
    ],
  });
  const s = await loadSettings();
  await updateGeneral({
    slots: { ...s.slots, video: { provider: pid, model: 'v1' } },
    budget: { dailyLimit: 1000, unit: '元' },
    concurrency: { video: 4 },
  });
  return pid;
}

test('提交响应丢失时标记为结果未知，不自动重提，且普通重报被拦截直到明确二次确认', async () => {
  await setupProvider();
  submitMode = 'drop';
  postCount = 0;

  const p = await createProject({ mode: 'original', title: '响应丢失测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });

  const q = await makeQuote(p.id, { shots: ['s1'] });
  await confirmQuote(p.id, q.quoteId);

  const deadline = Date.now() + 5000;
  let shot;
  while (Date.now() < deadline) {
    shot = (await getProject(p.id)).shots[0];
    if (shot.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 80));
  }
  assert.equal(shot.gen?.status, 'failed');
  assert.equal(shot.gen?.submitState, 'unknown', '响应丢失应标记 submitState=unknown');
  assert.equal(postCount, 1, '不能自动重试 POST');

  // 普通重新报价应被拒绝，防止重复付费
  await assert.rejects(() => makeQuote(p.id, { shots: ['s1'] }), /未知|确认/);

  // 明确二次确认（forceResubmit: true）允许重新报价
  const qForce = await makeQuote(p.id, { shots: ['s1'], forceResubmit: true });
  assert.ok(qForce.quoteId);
});

test('服务重启时处于 submitting 且无 taskId 的任务，标记未知且不自动重新 POST', async () => {
  const pid = await setupProvider();
  submitMode = 'ok';
  postCount = 0;

  const p = await createProject({ mode: 'original', title: '重启防重提' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{
      id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], sceneId: null, versions: [],
      gen: { status: 'submitting', providerId: pid, modelId: 'v1', seconds: 5, cost: 5, unit: '元' },
    }];
  });

  await resumeAll();
  await new Promise((r) => setTimeout(r, 200));

  const shot = (await getProject(p.id)).shots[0];
  assert.equal(shot.gen?.status, 'failed');
  assert.equal(shot.gen?.submitState, 'unknown');
  assert.equal(postCount, 0, '重启恢复绝不能对 submitting 无 taskId 的任务重新 POST');
});

test('已有 taskId 且非远端明确失败时，拒绝盲目重报，resume 只轮询不重 POST', async () => {
  const pid = await setupProvider();
  pollMode = 'failed';
  postCount = 0;
  pollCount = 0;

  const p = await createProject({ mode: 'original', title: '有taskId防重提' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{
      id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], sceneId: null, versions: [],
      gen: { status: 'failed', taskId: 'existing_task_99', submitState: 'running_unknown', providerId: pid, modelId: 'v1', seconds: 5, cost: 5, unit: '元', error: '网络超时' },
    }];
  });

  // 未强制确认时拒绝重新报价，提示先接着查
  await assert.rejects(() => makeQuote(p.id, { shots: ['s1'] }), /接着查|已有/);

  // 接着查只轮询，不重新 POST
  await resumeShot(p.id, 's1');
  const deadline = Date.now() + 10000;
  let shot;
  while (Date.now() < deadline) {
    shot = (await getProject(p.id)).shots[0];
    if (shot.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(postCount, 0, 'resumeShot 不应重新 POST');
  assert.ok(pollCount >= 1, 'resumeShot 应该轮询已有 taskId');
  assert.equal(shot.gen?.submitState, 'remote_failed', '远端明确返回 failed 应标记 remote_failed');

  // 远端明确失败后，正常重新报价应放行（不堵死正常重试）
  const qRetry = await makeQuote(p.id, { shots: ['s1'] });
  assert.ok(qRetry.quoteId);
});

test('单独首帧报价跳过 submitting 与 frameJob=queued 的镜头，防止并发重复画首帧', async () => {
  await setupProvider();
  const s = await loadSettings();
  const mockProv = s.providers.find((x) => x.type === 'mock');
  await updateGeneral({ slots: { ...s.slots, image: { provider: mockProv.id, model: mockProv.models.find((m) => m.kinds.includes('image')).id } } });

  const p = await createProject({ mode: 'original', title: '并发首帧防重测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '镜头1', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'submitting' }, frameJob: null },
      { id: 's2', index: 1, start: 5, end: 10, duration: 5, action: '镜头2', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' }, frameJob: { status: 'queued' } },
    ];
  });

  await assert.rejects(() => makeQuote(p.id, { frames: ['s1', 's2'] }), /没有要生成的东西/);
});

test('多段重做时若有段处于 submitting（即使有旧版本），maybeCompose 不能提前合成或关闭 autoCompose', async () => {
  await setupProvider();
  const { partIdOf } = await import('../server/lib/pipeline/whole.mjs');
  const p = await createProject({ mode: 'original', title: '多段重做防提前合成' });
  const pt1 = partIdOf(['s1']);
  const pt2 = partIdOf(['s2']);
  await updateProject(p.id, (pp) => {
    pp.autoCompose = true;
    pp.output.genMode = 'whole';
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 8, duration: 8, action: '段1', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
      { id: 's2', index: 1, start: 8, end: 16, duration: 8, action: '段2', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
    ];
    pp.parts = [
      { id: pt1, shotIds: ['s1'], versions: [{ id: 'v1', file: 'parts/p1/v1.mp4' }], selectedVersion: 'v1', gen: { status: 'idle' } },
      { id: pt2, shotIds: ['s2'], versions: [{ id: 'v_old', file: 'parts/p2/v_old.mp4' }], selectedVersion: 'v_old', gen: { status: 'submitting' } },
    ];
  });

  assert.equal(typeof maybeCompose, 'function', 'maybeCompose 应可测试');
  await maybeCompose(p.id);
  const after = await getProject(p.id);
  assert.equal(after.autoCompose, true, '有段处于 submitting 时不能关闭 autoCompose');
  assert.notEqual(after.job?.type, 'compose', '有段处于 submitting 时不能提前触发合成');
});
