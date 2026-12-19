import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-dur-test-'));
process.env.REMAKE_DATA = tmpDir;

const { videoCaps } = await import('../server/lib/providers/index.mjs');
const { partSeconds, partsOf } = await import('../server/lib/pipeline/whole.mjs');
const { genSeconds, makeQuote } = await import('../server/lib/pipeline/generate.mjs');
const { createProject, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, upsertProvider, updateGeneral } = await import('../server/lib/settings.mjs');
const { h3Seconds, hailuoSeconds } = await import('../server/lib/providers/minimax.mjs');
const { klingSeconds } = await import('../server/lib/providers/kling.mjs');

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('海螺 2.3：7 秒归一化为 10 秒，报价秒数与金额和实际提交一致', async () => {
  const provider = { id: 'p_mm', type: 'minimax', name: 'MiniMax', config: { apiKey: 'fake' } };
  const model = { id: 'MiniMax-Hailuo-2.3', label: '海螺 2.3', kinds: ['video'], price: 0.4, priceUnit: 'second', caps: { minDuration: 6, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'firstFrame' } };
  const caps = videoCaps(provider, model);

  for (const [dur, expected] of [[2, 6], [6, 6], [7, 10], [8, 10], [10, 10], [14, 10]]) {
    assert.equal(genSeconds({ duration: dur }, caps), expected, `海螺 shot ${dur}s 应归一化为 ${expected}s`);
    const p = { shots: [{ id: 's1', start: 0, end: dur, duration: dur }], parts: [] };
    const part = { id: 'pt1', shotIds: ['s1'] };
    assert.equal(partSeconds(p, part, caps), expected, `海螺 part ${dur}s 应归一化为 ${expected}s`);
  }
});

test('可灵：6 秒归一化为 10 秒，首尾边界与 klingSeconds 一致', async () => {
  const provider = { id: 'p_kl', type: 'kling', name: '可灵', config: { accessKey: 'a', secretKey: 'b' } };
  const model = { id: 'kling-v2-5-turbo', label: '可灵', kinds: ['video'], price: 0.5, priceUnit: 'second', caps: { minDuration: 5, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'firstFrame' } };
  const caps = videoCaps(provider, model);

  for (const [dur, expected] of [[1, 5], [5, 5], [6, 10], [7, 10], [10, 10], [15, 10]]) {
    assert.equal(genSeconds({ duration: dur }, caps), expected, `可灵 shot ${dur}s 应归一化为 ${expected}s`);
    assert.equal(Number(klingSeconds(dur)), expected);
    const p = { shots: [{ id: 's1', start: 0, end: dur, duration: dur }], parts: [] };
    const part = { id: 'pt1', shotIds: ['s1'] };
    assert.equal(partSeconds(p, part, caps), expected, `可灵 part ${dur}s 应归一化为 ${expected}s`);
  }
});

test('MiniMax H3 与 H3-Max 边界保持 4-15 / 5-15', () => {
  const provider = { id: 'p_mm', type: 'minimax', name: 'MiniMax', config: { apiKey: 'fake' } };
  const h3 = { id: 'MiniMax-H3', kinds: ['video'], price: 0.5, priceUnit: 'second' };
  const h3Max = { id: 'MiniMax-H3-Max', kinds: ['video'], price: 0.5, priceUnit: 'second' };
  const capsH3 = videoCaps(provider, h3);
  const capsMax = videoCaps(provider, h3Max);

  assert.equal(genSeconds({ duration: 2 }, capsH3), 4);
  assert.equal(genSeconds({ duration: 7 }, capsH3), 7);
  assert.equal(genSeconds({ duration: 20 }, capsH3), 15);
  assert.equal(genSeconds({ duration: 4 }, capsMax), 5);
  assert.equal(genSeconds({ duration: 15 }, capsMax), 15);
  assert.equal(h3Seconds('MiniMax-H3-Max', 4), 5);
});

test('makeQuote 对海螺 7 秒和可灵 6 秒按归一化后 10 秒报价', async () => {
  const mmId = await upsertProvider({
    type: 'minimax',
    name: 'MiniMax Test',
    config: { apiKey: 'fake-key' },
    models: [
      { id: 'MiniMax-Hailuo-2.3', label: '海螺 2.3', kinds: ['video'], price: 0.4, priceUnit: 'second', caps: { minDuration: 6, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'firstFrame' } },
    ],
  });
  const s = await loadSettings();
  const mmProv = s.providers.find((x) => x.id === mmId);
  const mockProv = s.providers.find((x) => x.type === 'mock');
  await updateGeneral({
    slots: {
      ...s.slots,
      video: { provider: mmId, model: 'MiniMax-Hailuo-2.3' },
      image: { provider: mockProv.id, model: mockProv.models.find((m) => m.kinds.includes('image')).id },
    },
  });

  const p = await createProject({ mode: 'original', title: '时长报价测试' });
  await updateProject(p.id, (pp) => {
    pp.shots = [{ id: 's1', index: 0, start: 0, end: 7, duration: 7, action: '走路', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }];
  });

  const qShot = await makeQuote(p.id, { shots: ['s1'] });
  const shotItem = qShot.items.find((i) => i.kind === 'shot');
  assert.equal(shotItem.seconds, 10);
  assert.equal(shotItem.seconds, hailuoSeconds(7));
  assert.equal(shotItem.amount, 4); // 10 * 0.4

  const caps = videoCaps(mmProv, mmProv.models[0]);
  const parts = partsOf(await (await import('../server/lib/store.mjs')).getProject(p.id), caps);
  const qPart = await makeQuote(p.id, { parts: [parts[0].id] });
  const partItem = qPart.items.find((i) => i.kind === 'part');
  assert.equal(partItem.seconds, 10);
  assert.equal(partItem.amount, 4);

  // 可灵 6 秒也应按 10 秒报价
  const klId = await upsertProvider({
    type: 'kling',
    name: 'Kling Test',
    config: { accessKey: 'ak', secretKey: 'sk' },
    models: [
      { id: 'kling-v2-5-turbo', label: '可灵 2.5', kinds: ['video'], price: 0.5, priceUnit: 'second' },
    ],
  });
  await updateGeneral({ slots: { ...(await loadSettings()).slots, video: { provider: klId, model: 'kling-v2-5-turbo' } } });
  await updateProject(p.id, (pp) => {
    pp.shots[0].end = 6;
    pp.shots[0].duration = 6;
  });
  const qKl = await makeQuote(p.id, { shots: ['s1'] });
  const klItem = qKl.items.find((i) => i.kind === 'shot');
  assert.equal(klItem.seconds, 10);
  assert.equal(klItem.amount, 5); // 10 * 0.5
});
