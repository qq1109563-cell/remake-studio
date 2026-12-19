import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-lock-test-'));
process.env.REMAKE_DATA = tmpDir;

const { createProject, getProject, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { confirmQuote, makeQuote, resumeShot } = await import('../server/lib/pipeline/generate.mjs');

const submittedBodies = [];
const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method === 'POST' && req.url === '/video-submit') {
      submittedBodies.push(JSON.parse(body || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `t_${submittedBodies.length}` }));
      return;
    }
    if (req.method === 'GET' && req.url.startsWith('/video-poll/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'failed', error: 'stop' }));
      return;
    }
    if (req.method === 'POST' && req.url === '/image-submit') {
      submittedBodies.push(JSON.parse(body || '{}'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      // 1x1 png base64
      res.end(JSON.stringify({ b64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }));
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

async function setupProviders() {
  const vidPid = await upsertProvider({
    type: 'custom-video',
    name: 'MultiModelVideo',
    config: {
      apiKey: 'SECRET_VIDEO_KEY_DO_NOT_LEAK',
      submitUrl: `${fakeBase}/video-submit`,
      submitBody: '{"model": "{{model}}", "prompt": "{{prompt}}", "duration": {{duration}}}',
      taskIdPath: 'id',
      pollUrl: `${fakeBase}/video-poll/{{taskId}}`,
      statusPath: 'status',
      doneValue: 'succeeded',
      failValue: 'failed',
      videoUrlPath: 'url',
    },
    models: [
      { id: 'cheap-v', label: '便宜版', kinds: ['video'], price: 0.2, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
      { id: 'expensive-v', label: '昂贵版', kinds: ['video'], price: 5.0, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
    ],
  });
  const imgPid = await upsertProvider({
    type: 'custom-image',
    name: 'MultiModelImage',
    config: {
      apiKey: 'SECRET_IMAGE_KEY_DO_NOT_LEAK',
      submitUrl: `${fakeBase}/image-submit`,
      submitBody: '{"model": "{{model}}", "prompt": "{{prompt}}"}',
      imageB64Path: 'b64',
    },
    models: [
      { id: 'cheap-img', label: '便宜图', kinds: ['image'], price: 0.1, priceUnit: 'image' },
      { id: 'expensive-img', label: '昂贵图', kinds: ['image'], price: 3.0, priceUnit: 'image' },
    ],
  });
  const s = await loadSettings();
  await updateGeneral({
    slots: {
      ...s.slots,
      video: { provider: vidPid, model: 'cheap-v' },
      image: { provider: imgPid, model: 'cheap-img' },
    },
    budget: { dailyLimit: 1000, unit: '元' },
  });
  return { vidPid, imgPid };
}

test('同厂商换贵模型后，旧报价不能确认执行', async () => {
  const { vidPid } = await setupProviders();
  const p = await createProject({ mode: 'original', title: '换模型测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '跑步', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });

  const q = await makeQuote(p.id, { shots: ['s1'] });
  assert.equal(q.totals['元'], 1); // 5 * 0.2

  // 同 provider 换到贵模型
  await updateGeneral({ slots: { ...(await loadSettings()).slots, video: { provider: vidPid, model: 'expensive-v' } } });
  await assert.rejects(() => confirmQuote(p.id, q.quoteId), /换掉|变化|重新报价/);
});

test('换出图模型后，旧报价不能确认执行', async () => {
  const { imgPid } = await setupProviders();
  const p = await createProject({ mode: 'original', title: '换图模型测试' });
  await updateProject(p.id, (pp) => {
    pp.cast = [{ id: 'c1', label: '主角', name: '小明', look: '短发白衬衫', originalLook: '', image: null }];
  });

  const q = await makeQuote(p.id, { cast: ['c1'] });
  assert.equal(q.totals['元'], 0.1);

  await updateGeneral({ slots: { ...(await loadSettings()).slots, image: { provider: imgPid, model: 'expensive-img' } } });
  await assert.rejects(() => confirmQuote(p.id, q.quoteId), /换掉|变化|重新报价/);
});

test('报价后修改镜头内容/清晰度，拒绝按旧报价执行且不落盘明文 Key', async () => {
  await setupProviders();
  const p = await createProject({ mode: 'original', title: '改内容测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '原始动作', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });

  const q = await makeQuote(p.id, { shots: ['s1'] });
  // 报价后修改清晰度或动作
  await updateProject(p.id, (pp) => {
    pp.output.resolution = '1080p';
    pp.shots[0].action = '改后的动作';
  });
  await assert.rejects(() => confirmQuote(p.id, q.quoteId), /变化|重新报价/);

  // 确认项目文件不含明文 API Key
  const raw = fs.readFileSync(path.join(tmpDir, 'projects', p.id, 'project.json'), 'utf8');
  assert.ok(!raw.includes('SECRET_VIDEO_KEY_DO_NOT_LEAK'));
  assert.ok(!raw.includes('SECRET_IMAGE_KEY_DO_NOT_LEAK'));
});

test('排队后、实际提交前更改内容，出队执行时拒绝按旧报价提交', async () => {
  await setupProviders();
  await updateGeneral({ concurrency: { video: 1 } });
  const p = await createProject({ mode: 'original', title: '排队后改内容' });
  await updateProject(p.id, (pp) => {
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '镜头一', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
      { id: 's2', index: 1, start: 5, end: 10, duration: 5, action: '镜头二原内容', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
    ];
  });
  submittedBodies.length = 0;
  const q = await makeQuote(p.id, { shots: ['s1', 's2'] });
  await confirmQuote(p.id, q.quoteId);
  // s1 占住唯一并发槽，立即修改 s2 的内容
  await updateProject(p.id, (pp) => {
    pp.shots[1].action = '镜头二已被篡改';
  });
  const deadline = Date.now() + 12000;
  let s2;
  while (Date.now() < deadline) {
    s2 = (await getProject(p.id)).shots[1];
    if (s2.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(s2.gen?.status, 'failed');
  assert.match(s2.gen?.error || '', /已变化|重新报价/);
  assert.equal(submittedBodies.length, 1, '只有 s1 应被提交，被修改的 s2 不应提交到厂商');
});

test('报价后把本机免费端点改为远端付费端点（baseUrl 变化），确认阶段拒绝执行', async () => {
  const mmPid = await upsertProvider({
    type: 'minimax',
    name: 'H3LocalThenRemote',
    config: { baseUrl: 'http://127.0.0.1:5192', apiKey: 'SECRET_MM_KEY_NO_LEAK' },
    models: [
      { id: 'MiniMax-H3', label: 'H3', kinds: ['video'], price: 0, priceUnit: 'second' },
    ],
  });
  await updateGeneral({ slots: { ...(await loadSettings()).slots, video: { provider: mmPid, model: 'MiniMax-H3' } } });

  const p = await createProject({ mode: 'original', title: '端点篡改测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });

  const q = await makeQuote(p.id, { shots: ['s1'] });
  assert.equal(q.totals['元'], 0);
  assert.equal(q.unpriced, false, '本机自部署 0 元不应标 unpriced');

  // 保持同一 providerId、modelId、price=0，只把 baseUrl 改成远端收费端点
  await upsertProvider({
    id: mmPid,
    type: 'minimax',
    name: 'H3LocalThenRemote',
    config: { baseUrl: 'https://api.minimax.cn', apiKey: 'SECRET_MM_KEY_NO_LEAK' },
    models: [
      { id: 'MiniMax-H3', label: 'H3', kinds: ['video'], price: 0, priceUnit: 'second' },
    ],
  });

  await assert.rejects(() => confirmQuote(p.id, q.quoteId), /已变化|重新报价/);
  const raw = fs.readFileSync(path.join(tmpDir, 'projects', p.id, 'project.json'), 'utf8');
  assert.ok(!raw.includes('SECRET_MM_KEY_NO_LEAK'), '不应在项目文件中落盘明文 Key');
});

test('排队后修改 custom-video 的 submitUrl/pollUrl/submitBody，出队阶段拒绝提交；且正常切槽位不影响已提交任务轮询', async () => {
  const { vidPid } = await setupProviders();
  await updateGeneral({ concurrency: { video: 1 } });

  const p = await createProject({ mode: 'original', title: '出队端点拦截测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [
      { id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '镜头1', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
      { id: 's2', index: 1, start: 5, end: 10, duration: 5, action: '镜头2', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } },
    ];
  });
  submittedBodies.length = 0;
  const q = await makeQuote(p.id, { shots: ['s1', 's2'] });
  await confirmQuote(p.id, q.quoteId);

  // 等 s1 已经提交出去、占住唯一并发槽，再修改同一厂商的 submitUrl / submitBody
  const dWait = Date.now() + 5000;
  while (Date.now() < dWait && submittedBodies.length < 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(submittedBodies.length, 1, 's1 应已提交');

  await upsertProvider({
    id: vidPid,
    type: 'custom-video',
    name: 'MultiModelVideo',
    config: {
      apiKey: 'SECRET_VIDEO_KEY_DO_NOT_LEAK',
      submitUrl: 'http://127.0.0.1:1/paid-remote-submit',
      submitBody: '{"model": "{{model}}", "prompt": "{{prompt}}", "duration": {{duration}}, "hd": true}',
      taskIdPath: 'id',
      pollUrl: `${fakeBase}/video-poll/{{taskId}}`,
      statusPath: 'status',
      doneValue: 'succeeded',
      failValue: 'failed',
      videoUrlPath: 'url',
    },
    models: [
      { id: 'cheap-v', label: '便宜版', kinds: ['video'], price: 0.2, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
      { id: 'expensive-v', label: '昂贵版', kinds: ['video'], price: 5.0, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'refs' } },
    ],
  });

  const deadline = Date.now() + 12000;
  let s2;
  while (Date.now() < deadline) {
    s2 = (await getProject(p.id)).shots[1];
    if (s2.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(s2.gen?.status, 'failed');
  assert.match(s2.gen?.error || '', /已变化|重新报价/);
  assert.equal(submittedBodies.length, 1, 'submitUrl 变化后 s2 不应被提交');

  // 正常切换全局 video 槽位到 mock 后，已有 taskId 的任务仍能按原 providerId 恢复查询
  const s = await loadSettings();
  const mockProv = s.providers.find((x) => x.type === 'mock');
  await updateGeneral({ slots: { ...s.slots, video: { provider: mockProv.id, model: mockProv.models.find((m) => m.kinds.includes('video')).id } } });

  const pPoll = await createProject({ mode: 'original', title: '切槽位恢复查询' });
  await updateProject(pPoll.id, (pp) => {
    pp.shots = [{
      id: 's1', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], sceneId: null, versions: [],
      gen: { status: 'failed', taskId: 'existing_123', submitState: 'running_unknown', providerId: vidPid, modelId: 'cheap-v', seconds: 5, cost: 1, unit: '元' },
    }];
  });
  await resumeShot(pPoll.id, 's1');
  const d2 = Date.now() + 10000;
  let polled;
  while (Date.now() < d2) {
    polled = (await getProject(pPoll.id)).shots[0];
    if (polled.gen?.status === 'failed') break;
    await new Promise((r) => setTimeout(r, 150));
  }
  assert.equal(polled.gen?.submitState, 'remote_failed', '切换全局槽位后，已提交任务仍应按原 providerId 正常查询到远端结果');
});
