import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { composeVideoPrompt, stripSpeakers } from '../server/lib/prompts.mjs';
import { image as customImage, fill } from '../server/lib/providers/custom.mjs';

// 1x1 透明 PNG
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
let server;
let base;
let polls = 0;
const seen = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ url: req.url, auth: req.headers.authorization, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/sync') return res.end(JSON.stringify({ data: [{ b64_json: PNG }] }));
    if (req.url === '/async') return res.end(JSON.stringify({ output: { task_id: 't1' } }));
    if (req.url === '/tasks/t1') {
      polls++;
      return res.end(JSON.stringify(polls < 2 ? { output: { task_status: 'RUNNING' } } : { output: { task_status: 'SUCCEEDED', results: [{ url: `${base}/img.png` }] } }));
    }
    if (req.url === '/img.png') {
      res.setHeader('Content-Type', 'image/png');
      return res.end(Buffer.from(PNG, 'base64'));
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rs-test-'));

test('模板填值：字符串转义，数字原样', () => {
  assert.equal(fill('{"p":"{{prompt}}","d":{{duration}}}', { prompt: '他说"好"\n', duration: 5 }), '{"p":"他说\\"好\\"\\n","d":5}');
});

test('自定义出图：同步接口，结果是 base64', async () => {
  const files = await customImage(
    { apiKey: 'k1', submitUrl: `${base}/sync`, submitHeaders: '{"Authorization":"Bearer {{apiKey}}","Content-Type":"application/json"}', submitBody: '{"model":"{{model}}","prompt":"{{prompt}}","size":"{{size}}"}', imageUrlPath: 'data[0].url', imageB64Path: 'data[0].b64_json' },
    { model: 'm', prompt: '一只猫', ratio: '9:16', outDir, name: 'a' },
  );
  assert.ok(fs.statSync(files[0]).size > 0);
  const req = seen.find((s) => s.url === '/sync');
  assert.equal(req.auth, 'Bearer k1');
  assert.deepEqual(JSON.parse(req.body), { model: 'm', prompt: '一只猫', size: '1080x1920' });
});

test('自定义出图：异步接口，轮询到成功再下载', async () => {
  const files = await customImage(
    {
      apiKey: 'k2',
      submitUrl: `${base}/async`,
      submitHeaders: '{"Authorization":"Bearer {{apiKey}}","X-DashScope-Async":"enable"}',
      submitBody: '{"model":"{{model}}","input":{"prompt":"{{prompt}}"}}',
      taskIdPath: 'output.task_id',
      pollUrl: `${base}/tasks/{{taskId}}`,
      statusPath: 'output.task_status',
      successValues: 'SUCCEEDED',
      failValues: 'FAILED',
      imageUrlPath: 'output.results[0].url',
      pollIntervalMs: 10,
    },
    { model: 'wanx', prompt: '海边', outDir, name: 'b' },
  );
  assert.ok(fs.statSync(files[0]).size > 0);
  assert.ok(polls >= 2);
});

test('多人台词原样交给模型，单人台词写明是谁说的', () => {
  const project = { output: {}, cast: [{ id: 'a', name: '林晓', look: 'x' }, { id: 'b', name: '周野', look: 'y' }], scenes: [] };
  const multi = composeVideoPrompt(project, { castIds: ['a', 'b'], dialogue: '周野：你放了什么？' }, { video: false, images: [] });
  assert.match(multi, /台词：周野：你放了什么？/);
  const single = composeVideoPrompt(project, { castIds: ['a'], dialogue: '好吃吗' }, { video: false, images: [] });
  assert.match(single, /林晓说：“好吃吗”/);
});

test('字幕去掉说话人', () => {
  assert.equal(stripSpeakers('周野：你一紧张就戴发圈。\n林晓：下次不放芥末'), '你一紧张就戴发圈。\n下次不放芥末');
  assert.equal(stripSpeakers('谁……谁放的？'), '谁……谁放的？');
});

test('对话：中转站过载（503/429）会等一会儿自动重试', async () => {
  const openai = await import('../server/lib/providers/openai.mjs');
  openai.setRetryWait(1);
  const orig = globalThis.fetch;
  const codes = [503, 429, 200];
  let calls = 0;
  globalThis.fetch = async () => {
    const code = codes[calls++];
    if (code !== 200) return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: code });
    return new Response(JSON.stringify({ choices: [{ message: { content: '好' } }] }), { status: 200 });
  };
  try {
    const r = await openai.chat({ baseUrl: 'http://x/v1', apiKey: 'k' }, { model: 'm', messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.text, '好');
    assert.equal(calls, 3);
    // 一直过载：重试 3 次后放弃
    calls = 0;
    codes.splice(0, 3, 503, 503, 503, 503, 503);
    await assert.rejects(openai.chat({ baseUrl: 'http://x/v1', apiKey: 'k' }, { model: 'm', messages: [{ role: 'user', content: 'hi' }] }), /503/);
    assert.equal(calls, 4);
  } finally {
    globalThis.fetch = orig;
  }
});

test('报价：本机地址的自部署模型单价 0 就是不花钱，不提示“没填单价”', async () => {
  const { isSelfHosted } = await import('../server/lib/providers/index.mjs');
  assert.equal(isSelfHosted({ config: { baseUrl: 'http://127.0.0.1:5192' } }), true);
  assert.equal(isSelfHosted({ config: { submitUrl: 'http://localhost:5191/v1/videos' } }), true);
  assert.equal(isSelfHosted({ config: { baseUrl: 'https://api.minimax.cn' } }), false);
  assert.equal(isSelfHosted({ config: { baseUrl: 'http://127.0.0.1.evil.com' } }), false);
});

test('报价：MiniMax H3 这类连参考视频也收费的，原片参考的秒数另算', async () => {
  const { quoteOne } = await import('../server/lib/providers/index.mjs');
  const { PROVIDER_TYPES } = await import('../server/lib/settings.mjs');
  const h3 = PROVIDER_TYPES.minimax.starter.find((m) => m.id === 'MiniMax-H3');
  const prov = { type: 'minimax', config: { baseUrl: 'https://api.minimax.cn' } };
  const a = await quoteOne(prov, h3, { seconds: 15, refSeconds: 15 });
  assert.equal(a.amount, 15, '输出 15 秒 × 0.5 + 参考 15 秒 × 0.5');
  assert.equal(a.unpriced, false);
  const b = await quoteOne(prov, h3, { seconds: 15 });
  assert.equal(b.amount, 7.5, '没用原片参考就只算输出');
  const img = PROVIDER_TYPES.minimax.starter.find((m) => m.id === 'MiniMax-H3-Image');
  assert.ok((await quoteOne(prov, img, { count: 2 })).amount > 0, '出图也有默认单价');
});
