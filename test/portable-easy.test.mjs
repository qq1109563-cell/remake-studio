import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { originalMock } from '../server/lib/providers/mock.mjs';
import { genModeOf } from '../server/lib/pipeline/whole.mjs';

test('模拟原创分镜总时长与目标一致，标题保留完整输入', () => {
  const idea = '一只猫在雨夜寻找回家的路，最后发现门口有一盏灯';
  const result = originalMock({ idea, targetSeconds: 30, minDur: 2, maxDur: 10 });
  assert.equal(result.title, idea);
  assert.equal(result.shots.reduce((n, s) => n + s.duration, 0), 30);
  assert.match(result.summary, /^模拟：/);
  assert.ok(result.shots.every((s) => !/[（(]模拟[）)]/.test(`${s.action}${s.dialogue}${s.lighting}`)));
});

test('启动时占用非 5180 端口会自动切换并打印实际地址', async (t) => {
  const occupied = await new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => occupied.close());
  const port = occupied.address().port;
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'remake-port-test-'));
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', OPEN_BROWSER: '0', REMAKE_DATA: data },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    child.kill();
    await fs.rm(data, { recursive: true, force: true });
  });
  let output = '';
  child.stdout.on('data', (b) => { output += b; });
  child.stderr.on('data', (b) => { output += b; });
  const actual = await new Promise((resolve, reject) => {
    const deadline = Date.now() + 5000;
    const poll = () => {
      const m = output.match(/已启动：http:\/\/127\.0\.0\.1:(\d+)/);
      if (m) return resolve(Number(m[1]));
      if (Date.now() > deadline) return reject(new Error(`启动超时：${output}`));
      setTimeout(poll, 25);
    };
    poll();
  });
  assert.notEqual(actual, port);
  assert.match(output, new RegExp(`端口 ${port} 被占用`));
  assert.notEqual(actual, 5180);
});

test('一键页使用整条模式，按镜头模式只由高级页显式选择', () => {
  assert.equal(genModeOf({ output: {} }), 'whole');
  assert.equal(genModeOf({ output: { genMode: 'whole' } }), 'whole');
  assert.equal(genModeOf({ output: { genMode: 'shots' } }), 'shots');
});
