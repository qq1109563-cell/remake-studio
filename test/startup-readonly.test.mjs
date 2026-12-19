import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('启动扫描旧项目不写内容、不刷新更新时间与排序，纯 reserved 孤儿释放而活跃和未知额度保留', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-startup-readonly-'));
  try {
    const projects = [
      { id: 'pj_old', updatedAt: '2020-01-01T00:00:00.000Z' },
      { id: 'pj_new', updatedAt: '2022-02-02T00:00:00.000Z' },
    ].map((p) => ({ ...p, title: p.id, output: {}, cast: [], scenes: [], shots: [], parts: [] }));
    projects[0].shots.push({ id: 's', versions: [], gen: { status: 'failed', submitState: 'unknown', reservationId: 'unknown_gen' } });
    for (const p of projects) {
      fs.mkdirSync(path.join(dir, 'projects', p.id), { recursive: true });
      fs.writeFileSync(path.join(dir, 'projects', p.id, 'project.json'), JSON.stringify(p));
    }
    const before = projects.map((p) => fs.readFileSync(path.join(dir, 'projects', p.id, 'project.json'), 'utf8'));
    const rows = [
      { id: 'orphan', billingState: 'reserved' },
      { id: 'unknown_gen', billingState: 'reserved' },
      { id: 'submitting', billingState: 'submitting' },
      { id: 'submitted', billingState: 'submitted' },
      { id: 'unknown', billingState: 'unknown' },
      { id: 'legacy' },
    ];
    fs.writeFileSync(path.join(dir, 'ledger.json'), JSON.stringify({ entries: [], reservations: rows }));
    const code = `
      import assert from 'node:assert/strict';
      import { listProjects, getProject } from './server/lib/store.mjs';
      import { resumeAll } from './server/lib/pipeline/generate.mjs';
      const before = await listProjects();
      await resumeAll(); await resumeAll();
      assert.deepEqual(await listProjects(), before);
      console.log(JSON.stringify((await listProjects()).map((p) => p.id)));
    `;
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), env: { ...process.env, REMAKE_DATA: dir }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), ['pj_new', 'pj_old']);
    assert.deepEqual(projects.map((p) => fs.readFileSync(path.join(dir, 'projects', p.id, 'project.json'), 'utf8')), before);
    const ledger = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.json')));
    assert.deepEqual(ledger.reservations.map((r) => r.id).sort(), ['legacy', 'submitted', 'submitting', 'unknown', 'unknown_gen']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
