import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const DATA_DIR = path.resolve(process.env.REMAKE_DATA || path.join(ROOT, 'data'));
export const PROJECTS_DIR = path.join(DATA_DIR, 'projects');

export function newId(prefix = '') {
  return prefix + randomBytes(5).toString('hex');
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
  return dir;
}

export async function readJSON(file, fallback = undefined) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT' && fallback !== undefined) return structuredClone(fallback);
    throw e;
  }
}

// 原子写：先写临时文件再改名，避免断电或崩溃时写坏 JSON
export async function writeJSON(file, data) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fsp.rename(tmp, file);
}

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * 运行外部程序（不经过 shell，参数原样传递）。
 * 返回 { code, stdout, stderr }；超时会杀掉进程并报错。
 */
export function run(cmd, args, { cwd, env, timeoutMs = 0, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: env ? { ...process.env, ...env } : process.env,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timer;
    if (timeoutMs) {
      timer = setTimeout(() => {
        child.kill();
        reject(new Error(`${path.basename(cmd)} 超时（${Math.round(timeoutMs / 1000)} 秒）`));
      }, timeoutMs);
    }
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e.code === 'ENOENT' ? new Error(`找不到程序：${cmd}`) : e);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

/** 并发执行，limit 个一组 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 从模型回复里取出 JSON（容忍 ```json 包裹和前后多余文字） */
/**
 * 复刻时只写了“换成什么样”、没起名字：从描述里取一个短称呼（提示词里要用它指这个人/这个场景）。
 * 比如“十九岁男大学生，寸头，灰卫衣” → “十九岁男大学生”
 */
export function autoName(look, kind) {
  const parts = String(look || '').split(/[，,。；;、\n]/).map((s) => s.trim()).filter(Boolean);
  if (kind === 'cast') {
    const hit = parts.find((s) => s.length <= 10 && /(人|生|孩|男|女|叔|姨|爷|奶|哥|姐|弟|妹|妈|爸|士|员|师|者|主|娘|郎|仔|宝|侠|总|板|长|猫|狗)$/.test(s));
    return hit || '新人物';
  }
  return (parts[0] || '新场景').slice(0, 12);
}

export function parseJSONLoose(text) {
  if (typeof text !== 'string') return text;
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  try {
    return JSON.parse(body);
  } catch {}
  const start = body.search(/[[{]/);
  if (start < 0) throw new Error('模型没有返回 JSON');
  const open = body[start];
  const close = open === '{' ? '}' : ']';
  const end = body.lastIndexOf(close);
  if (end <= start) throw new Error('模型返回的 JSON 不完整');
  return JSON.parse(body.slice(start, end + 1));
}

export function fmtTime(sec) {
  const s = Math.max(0, sec || 0);
  const m = Math.floor(s / 60);
  const r = (s - m * 60).toFixed(1).padStart(4, '0');
  return `${m}:${r}`;
}

export function srtTime(sec) {
  const ms = Math.round(sec * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

export function todayKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 下载远程文件到本地 */
export async function download(url, outFile, { headers } = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`下载失败：HTTP ${res.status}`);
  await ensureDir(path.dirname(outFile));
  const buf = Buffer.from(await res.arrayBuffer());
  await fsp.writeFile(outFile, buf);
  return outFile;
}

/** 按 a.b[0].c 这样的路径取值，给“自定义接口”用 */
export function getPath(obj, p) {
  if (!p) return undefined;
  return p
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter(Boolean)
    .reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

export function mimeOf(file) {
  const ext = path.extname(file).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.mp4': 'video/mp4',
      '.mov': 'video/quicktime',
      '.webm': 'video/webm',
      '.mp3': 'audio/mpeg',
      '.wav': 'audio/wav',
      '.m4a': 'audio/mp4',
      '.srt': 'text/plain; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.ico': 'image/x-icon',
    }[ext] || 'application/octet-stream'
  );
}

export async function fileToDataUrl(file) {
  const buf = await fsp.readFile(file);
  return `data:${mimeOf(file)};base64,${buf.toString('base64')}`;
}
