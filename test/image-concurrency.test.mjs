import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-image-concurrency-'));
process.env.REMAKE_DATA = tmp;
const { createProject, getProject, listProjects, readLedger, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { confirmQuote, makeQuote } = await import('../server/lib/pipeline/generate.mjs');
let calls = 0;
const pending = [];
const server = http.createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    calls++;
    pending.push(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ image: Buffer.from('offline image').toString('base64') }));
    });
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const provider = await upsertProvider({
  type: 'custom-image', name: '离线图片并发服务',
  config: { submitUrl: `http://127.0.0.1:${server.address().port}/image`, submitBody: '{"prompt":"{{prompt}}"}', imageB64Path: 'image' },
  models: [{ id: 'image', kinds: ['image'], price: 2, priceUnit: 'image' }],
});
const settings = await loadSettings();
await updateGeneral({ slots: { ...settings.slots, image: { provider, model: 'image' } }, budget: { dailyLimit: 1000, unit: '元' } });
test.after(async () => {
  pending.splice(0).forEach((r) => r());
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});
async function until(fn) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('离线任务未在时限内完成');
}
async function project(kind) {
  const p = await createProject({ mode: 'original', title: '图片计费并发回归' });
  await updateProject(p.id, (x) => {
    x[kind === 'cast' ? 'cast' : 'scenes'] = ['a', 'b', 'c'].map((id) => ({ id, label: id, look: `新的${id}` }));
  });
  return p;
}
async function drain(p) {
  await until(async () => {
    pending.splice(0).forEach((r) => r());
    const x = await getProject(p.id);
    return ![...x.cast, ...x.scenes].some((it) => ['queued', 'running'].includes(it.imageJob?.status));
  });
  await until(async () => !(await readLedger()).reservations.some((r) => r.projectId === p.id));
}

for (const [kind, field] of [['cast', 'cast'], ['scene', 'scenes']]) {
  test(`${kind}：正常报价保留项目内容、更新时间与首页排序`, async () => {
    const p = await project(kind);
    p.updatedAt = '2020-01-01T00:00:00.000Z';
    await fs.promises.writeFile(path.join(tmp, 'projects', p.id, 'project.json'), JSON.stringify(p));
    const before = structuredClone(p);
    const order = await listProjects();
    const disk = fs.readFileSync(path.join(tmp, 'projects', p.id, 'project.json'), 'utf8');
    const q = await makeQuote(p.id, { [field]: ['a', 'a'] });
    assert.equal(q.items.length, 1);
    assert.deepEqual(await getProject(p.id), before);
    assert.deepEqual(await listProjects(), order);
    assert.equal(fs.readFileSync(path.join(tmp, 'projects', p.id, 'project.json'), 'utf8'), disk);
  });

  test(`${kind}：同批重复与两份报价并发确认仅出图一次、计费一次且只预占一次`, async () => {
    const p = await project(kind);
    const before = calls;
    const q1 = await makeQuote(p.id, { [field]: ['a', 'a'] });
    const q2 = await makeQuote(p.id, { [field]: ['a'] });
    const results = await Promise.all([confirmQuote(p.id, q1.quoteId), confirmQuote(p.id, q2.quoteId)]);
    await until(() => calls > before);
    const reserved = (await readLedger()).reservations.filter((r) => r.projectId === p.id);
    try {
      assert.equal(q1.items.length, 1, '同批重复目标只报价一项');
      assert.equal(results.reduce((n, r) => n + r.images, 0), 1);
      assert.equal(calls - before, 1, '厂商只收到一次实际调用');
      assert.equal(reserved.length, 1, '不能先重复预占再释放');
      await assert.rejects(() => makeQuote(p.id, { [field]: ['a'] }), /正在|生成|提交/);
    } finally { await drain(p); }
    const entries = (await readLedger()).entries.filter((e) => e.projectId === p.id);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].amount, 2);
    const again = await makeQuote(p.id, { [field]: ['a'] });
    await confirmQuote(p.id, again.quoteId);
    await until(() => calls > before + 1);
    await drain(p);
    assert.equal(calls - before, 2, '完成后主动再次生成仍然正常');
  });

  test(`${kind}：部分重叠报价仅为三个不同目标预占和调用，旧队列不能覆盖新任务`, async () => {
    const p = await project(kind);
    const before = calls;
    const q1 = await makeQuote(p.id, { [field]: ['a', 'b'] });
    const q2 = await makeQuote(p.id, { [field]: ['b', 'c'] });
    const result = await Promise.all([confirmQuote(p.id, q1.quoteId), confirmQuote(p.id, q2.quoteId)]);
    try {
      assert.equal(result.reduce((n, r) => n + r.images, 0), 3);
      assert.equal((await readLedger()).reservations.filter((r) => r.projectId === p.id).length, 3);
    } finally { await drain(p); }
    assert.equal(calls - before, 3);
    assert.equal((await readLedger()).entries.filter((e) => e.projectId === p.id).length, 3);
  });

  test(`${kind}：在途旧回调不清除新占位，过期的队列不二次调用`, async () => {
    const p = await project(kind);
    const before = calls;
    const q = await makeQuote(p.id, { [field]: ['a', 'b'] });
    await confirmQuote(p.id, q.quoteId);
    await until(() => calls === before + 1);
    await updateProject(p.id, (x) => {
      const list = x[kind === 'cast' ? 'cast' : 'scenes'];
      for (const it of list.slice(0, 2)) it.imageJob = { status: 'queued', reservationId: `new_${it.id}` };
    });
    pending.splice(0).forEach((r) => r());
    await until(async () => (await readLedger()).entries.some((e) => e.projectId === p.id));
    await new Promise((r) => setTimeout(r, 50));
    const list = (await getProject(p.id))[kind === 'cast' ? 'cast' : 'scenes'];
    try {
      assert.equal(calls - before, 1);
      assert.equal(list[0].imageJob?.reservationId, 'new_a');
      assert.equal(list[0].image, undefined, '旧任务不能覆盖新任务的图片');
      assert.equal(list[1].imageJob?.reservationId, 'new_b');
    } finally { pending.splice(0).forEach((r) => r()); }
  });
}
