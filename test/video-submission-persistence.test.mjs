import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

for (const kind of ['shot', 'part']) {
  for (const fault of ['ledger', 'project']) {
    test(`${kind}：厂商接受后${fault === 'ledger' ? '账本' : '项目'}持续写失败，重载仍保留 taskId 并拒绝普通重提`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-video-persistence-'));
      const run = (code) => {
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: process.cwd(), env: { ...process.env, REMAKE_DATA: dir }, encoding: 'utf8', timeout: 15000 });
        assert.equal(r.status, 0, r.stderr || String(r.error));
        return JSON.parse(r.stdout.trim());
      };
      try {
        const first = run(`
          import assert from 'node:assert/strict';
          import fs from 'node:fs';
          import fsp from 'node:fs/promises';
          import http from 'node:http';
          import path from 'node:path';
          const { createProject, getProject, updateProject, readLedger } = await import('./server/lib/store.mjs');
          const { loadSettings, updateGeneral, upsertProvider } = await import('./server/lib/settings.mjs');
          const { confirmQuote, makeQuote } = await import('./server/lib/pipeline/generate.mjs');
          const { partIdOf } = await import('./server/lib/pipeline/whole.mjs');
          const server = http.createServer((_req, res) => { res.writeHead(500); res.end(); });
          await new Promise((r) => server.listen(0, '127.0.0.1', r));
          const base = 'http://127.0.0.1:' + server.address().port;
          const provider = await upsertProvider({ type: 'custom-video', name: 'offline', config: { submitUrl: base + '/submit', submitBody: '{}', taskIdPath: 'id', pollUrl: base + '/poll/{{taskId}}' }, models: [{ id: 'v', kinds: ['video'], price: 1, priceUnit: 'second', caps: { minDuration: 4, maxDuration: 10, refMode: 'refs' } }] });
          const settings = await loadSettings();
          await updateGeneral({ slots: { ...settings.slots, video: { provider, model: 'v' } }, budget: { dailyLimit: 5, unit: '元' } });
          const p = await createProject({ mode: 'original', title: '落盘失败回归' });
          await updateProject(p.id, (x) => { x.shots = [{ id: 's', index: 0, start: 0, end: 5, duration: 5, action: '画面', dialogue: '', castIds: [], versions: [], gen: { status: 'idle' } }]; });
          const targetId = ${JSON.stringify(kind)} === 'shot' ? 's' : partIdOf(['s']);
          const input = { [${JSON.stringify(kind)} === 'shot' ? 'shots' : 'parts']: [targetId] };
          const q = await makeQuote(p.id, input);
          const stale = await makeQuote(p.id, input);
          const originalRename = fsp.rename;
          let accepted = false, posts = 0, writesFailed = 0;
          fsp.rename = async (src, dest) => {
            if (accepted && path.basename(dest) === ${JSON.stringify(fault === 'ledger' ? 'ledger.json' : 'project.json')}) { writesFailed++; throw new Error('injected persistent ${fault} write failure'); }
            return originalRename(src, dest);
          };
          globalThis.fetch = async (url) => {
            assert.equal(String(url), base + '/submit');
            posts++;
            const row = (await readLedger()).reservations[0];
            assert.equal(row.billingState, 'submitting', '调用前须持久化 submitting');
            accepted = true;
            return new Response(JSON.stringify({ id: 'accepted_remote_task' }));
          };
          await confirmQuote(p.id, q.quoteId);
          const deadline = Date.now() + 3000;
          while (Date.now() < deadline) {
            const x = await getProject(p.id);
            const gen = (${JSON.stringify(kind)} === 'shot' ? x.shots : x.parts)[0].gen;
            if (gen.status === 'failed' && writesFailed > 0) break;
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.ok(writesFailed > 0, '必须实际触发写失败');
          await assert.rejects(() => confirmQuote(p.id, stale.quoteId), /已有|未知|确认|提交/);
          assert.equal(posts, 1);
          const project = JSON.parse(fs.readFileSync(path.join(process.env.REMAKE_DATA, 'projects', p.id, 'project.json')));
          const ledger = await readLedger();
          assert.equal(ledger.reservations.length, 1);
          console.log(JSON.stringify({ project, ledger, id: p.id, targetId }));
          process.exit(0);
        `);
        const gen = (kind === 'shot' ? first.project.shots : first.project.parts)[0].gen;
        const row = first.ledger.reservations[0];
        assert.equal(gen.taskId || row.taskId, 'accepted_remote_task', 'taskId 必须落在项目或现有账本中');
        const second = run(`
          import assert from 'node:assert/strict';
          const { getProject, updateProject, readLedger, spentToday } = await import('./server/lib/store.mjs');
          const { makeQuote, confirmQuote, resumeAll } = await import('./server/lib/pipeline/generate.mjs');
          let requests = 0;
          globalThis.fetch = async () => { requests++; throw new Error('不得发送第二次请求'); };
          const id = ${JSON.stringify(first.id)};
          const input = { [${JSON.stringify(kind)} === 'shot' ? 'shots' : 'parts']: [${JSON.stringify(first.targetId)}] };
          const p = await getProject(id);
          const gen = (${JSON.stringify(kind)} === 'shot' ? p.shots : p.parts)[0].gen;
          const ledger = await readLedger();
          assert.equal(gen.taskId || ledger.reservations[0].taskId, 'accepted_remote_task');
          await assert.rejects(() => makeQuote(id, input), /已有|未知|确认|提交/);
          await resumeAll();
          assert.equal((${JSON.stringify(kind)} === 'shot' ? p.shots : p.parts)[0].gen.taskId, 'accepted_remote_task', '启动从账本恢复任务编号');
          // 删除 taskId 不能把 running_unknown 或账本中的已提交证据变成安全重试。
          await updateProject(id, (x) => { const g = (${JSON.stringify(kind)} === 'shot' ? x.shots : x.parts)[0].gen; delete g.taskId; g.status = 'failed'; g.submitState = 'running_unknown'; });
          await assert.rejects(() => makeQuote(id, input), /已有|未知|确认|提交/);
          await resumeAll();
          await assert.rejects(() => makeQuote(id, input), /已有|未知|确认|提交/);
          const force = await makeQuote(id, { ...input, forceResubmit: true });
          await assert.rejects(() => confirmQuote(id, force.quoteId), /上限/);
          assert.equal(requests, 0);
          assert.equal((await readLedger()).reservations.length, 1);
          assert.equal(await spentToday(), 5);
          console.log(JSON.stringify({ requests }));
        `);
        assert.equal(second.requests, 0);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
}
