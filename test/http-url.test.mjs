import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

function rawHttpGet(port, rawPath) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1', () => {
      sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      data += chunk;
    });
    sock.on('end', () => {
      const firstLine = data.split('\r\n')[0] || '';
      const m = firstLine.match(/^HTTP\/\d\.\d\s+(\d+)/);
      resolve({ status: m ? Number(m[1]) : 0, raw: data });
    });
    sock.on('error', reject);
  });
}

async function waitForServer(port, child, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited early with code ${child.exitCode}`);
    try {
      const r = await rawHttpGet(port, '/api/projects');
      if (r.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error('server did not become ready in time');
}

test('非法 URL（/%FF 等）返回 400 且不让本地服务崩溃', async () => {
  const port = await getFreePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remake-url-test-'));
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', REMAKE_DATA: dataDir, OPEN_BROWSER: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });
  try {
    await waitForServer(port, child);
    for (const badPath of ['/%FF', '/api/%FF', '/files/%E0%A4%A/a.mp4']) {
      const res = await rawHttpGet(port, badPath);
      assert.equal(res.status, 400, `期望 ${badPath} 返回 400，实际 ${res.status} (${stderr})`);
    }
    assert.equal(child.exitCode, null, '收到非法 URL 后服务进程不应退出');
    const ok = await rawHttpGet(port, '/api/projects');
    assert.equal(ok.status, 200, '非法 URL 之后正常请求仍应返回 200');
  } finally {
    if (child.exitCode === null) child.kill('SIGTERM');
    await new Promise((r) => {
      if (child.exitCode !== null) return r();
      child.once('exit', r);
      setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
        r();
      }, 2000);
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
