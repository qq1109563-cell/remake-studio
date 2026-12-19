import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-analyze-test-'));
process.env.REMAKE_DATA = tmpDir;

const { createProject, getProject, listProjects, projectDir, relPath, updateProject } = await import('../server/lib/store.mjs');
const { loadSettings, updateGeneral, upsertProvider } = await import('../server/lib/settings.mjs');
const { analyzeRemake } = await import('../server/lib/pipeline/analyze.mjs');
const { makeQuote } = await import('../server/lib/pipeline/generate.mjs');

let visionCalls = 0;
let chatCalls = 0;
let failChat = true;

const fakeServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      const j = JSON.parse(body || '{}');
      const isVision = JSON.stringify(j.messages || []).includes('image_url');
      if (isVision) {
        visionCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                shotSize: '中景', camera: '固定', action: '人物站在镜头前', emotion: '平静', lighting: '自然光', onScreenText: '', purpose: '开场', brands: [],
              }),
            },
          }],
        }));
        return;
      }
      chatCalls++;
      if (failChat) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '模拟总结阶段失败' } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              title: '拆解测试片',
              summary: '一条测试视频',
              hook: '开场抓人',
              structure: ['开场'],
              whyViral: ['节奏好'],
              remakeTips: ['换人物'],
              cast: [{ key: 'p1', label: '主角', look: '黑衣青年', shots: [1] }],
              scenes: [{ key: 'sc1', label: '室内', look: '明亮房间', shots: [1] }],
            }),
          },
        }],
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

await new Promise((r) => fakeServer.listen(0, '127.0.0.1', r));
const fakeBase = `http://127.0.0.1:${fakeServer.address().port}/v1`;

test.after(async () => {
  await new Promise((r) => fakeServer.close(r));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('拆解中后段失败可见且阻止误付费；重试保留镜头ID/人工编辑/人物场景且复用成功产物', async () => {
  const pid = await upsertProvider({
    type: 'openai',
    name: 'FakeOpenAI',
    config: { baseUrl: fakeBase, apiKey: 'fake' },
    models: [
      { id: 'v-model', label: '看图', kinds: ['vision'] },
      { id: 'c-model', label: '对话', kinds: ['chat'] },
    ],
  });
  const s = await loadSettings();
  await updateGeneral({
    slots: {
      ...s.slots,
      vision: { provider: pid, model: 'v-model' },
      chat: { provider: pid, model: 'c-model' },
    },
  });

  const p = await createProject({ mode: 'remake', title: '中后段失败测试' });
  const srcFile = path.join(projectDir(p.id), 'source.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=2:r=24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', srcFile]);
  await updateProject(p.id, (pp) => {
    pp.source = { file: relPath(p.id, srcFile), name: 'source.mp4' };
  });

  // 第一次拆解：视觉成功，总结阶段失败
  failChat = true;
  visionCalls = 0;
  chatCalls = 0;
  await analyzeRemake(p.id);

  const afterFail = await getProject(p.id);
  assert.equal(afterFail.job?.status, 'failed', '总结失败应记录 job.status=failed');
  assert.ok(afterFail.shots.length >= 1, '失败前已切出镜头');
  const firstShotId = afterFail.shots[0].id;
  const visionCallsFirstRun = visionCalls;
  assert.ok(visionCallsFirstRun >= 1);

  // 首页列表应显示 stage='failed'（不能因为 shots.length > 0 就当成 ready）
  const listed = (await listProjects()).find((x) => x.id === p.id);
  assert.equal(listed.stage, 'failed', 'shots>0 但拆解失败时 stage 必须为 failed');

  // 拆解未完成时不应允许报价付费生成
  await assert.rejects(() => makeQuote(p.id, { shots: [firstShotId] }), /拆解|重试|未完成/);

  // 模拟用户在失败前/后已做了人工编辑和人物设定
  await updateProject(p.id, (pp) => {
    pp.shots[0].dialogue = '用户手写台词';
    pp.cast = [{ id: 'c_keep', label: '保留人物', originalLook: '旧', name: '张三', look: '新造型', image: null, originalImage: null }];
  });

  // 重试拆解：总结成功
  failChat = false;
  await analyzeRemake(p.id);

  const afterRetry = await getProject(p.id);
  assert.equal(afterRetry.job?.status, 'done');
  assert.equal(afterRetry.shots[0].id, firstShotId, '重试不能重建镜头 ID');
  assert.equal(afterRetry.shots[0].dialogue, '用户手写台词', '重试不能覆盖用户人工编辑的台词');
  assert.equal(visionCalls, visionCallsFirstRun, '已看懂的镜头重试时应复用，不重复调视觉模型');
  assert.ok(afterRetry.cast.some((c) => c.id === 'c_keep'), '重试不能清空已有的人物设定');
  assert.ok(afterRetry.report?.summary, '重试应补齐拆解报告');
});
