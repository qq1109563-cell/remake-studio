import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-overlap-test-'));
process.env.REMAKE_DATA = data;
const { makeQuote, quoteItemsOverlap, quoteOverlap, __testInjectQuote, confirmQuote } = await import('../server/lib/pipeline/generate.mjs');
const { createProject, getProject, readLedger, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral } = await import('../server/lib/settings.mjs');
const { partsOf } = await import('../server/lib/pipeline/whole.mjs');

test.after(() => fs.rmSync(data, { recursive: true, force: true }));

async function project() {
  const s = await loadSettings();
  await updateGeneral({ slots: { ...s.slots, video: { provider: 'mock', model: 'mock-video' } } });
  const p = await createProject({ mode: 'original', title: '重叠报价测试' });
  await updateProject(p.id, (x) => { x.shots = [{ id: 's1', index: 0, start: 0, end: 4, duration: 4, action: '动作', dialogue: '', castIds: [], sceneId: null, versions: [], gen: { status: 'idle' } }]; });
  return getProject(p.id);
}

test('新项目 p.parts 为空时，shot 与覆盖它的 part 同一报价被拒绝且无预占', async () => {
  const p = await project();
  const caps = { minDuration: 2, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, refMode: 'refs' };
  const [part] = partsOf(p, caps);
  assert.equal(p.parts?.length || 0, 0);
  assert.equal(quoteOverlap(p, ['s1'], [part.id], caps), true);
  await assert.rejects(makeQuote(p.id, { shots: ['s1'], parts: [part.id] }), /同一份报价/);
  assert.deepEqual((await readLedger()).reservations, []);
});

test('确认阶段按报价 items 的 shotIds 再次拒绝重叠，不依赖落盘 parts', async () => {
  assert.equal(quoteItemsOverlap([{ kind: 'shot', id: 's1' }, { kind: 'part', id: 'p1', shotIds: ['s1'] }]), true);
  assert.equal(quoteItemsOverlap([{ kind: 'shot', id: 's1' }, { kind: 'part', id: 'p1', shotIds: ['s2'] }]), false);
  const p = await project();
  const qid = 'q_overlap_confirm_test';
  __testInjectQuote(qid, { projectId: p.id, items: [{ kind: 'shot', id: 's1' }, { kind: 'part', id: 'p1', shotIds: ['s1'] }] });
  await assert.rejects(confirmQuote(p.id, qid), /同一份报价不能同时包含/);
  assert.deepEqual((await readLedger()).reservations, []);
});
