// 自定义接口（出视频 / 出图）：客户按模板填提交地址、查询地址和返回字段位置。
// 同步接口：提交就直接返回结果；异步接口：提交拿任务 ID，再按查询地址轮询。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, download, ensureDir, fileToDataUrl, getPath as getOne, sleep } from '../util.mjs';
import { httpError } from './openai.mjs';

/** 把 {{name}} 换成值；字符串按 JSON 转义（模板里放在引号内），数字原样 */
export function fill(tpl, vars) {
  return String(tpl || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => {
    const v = vars[k];
    if (v === undefined || v === null) return '';
    if (typeof v === 'number') return String(v);
    return JSON.stringify(String(v)).slice(1, -1);
  });
}

function parseJSONField(text, name) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`“${name}”不是有效的 JSON，请检查模板`);
  }
}

function headersOf(cfg, vars) {
  return parseJSONField(fill(cfg.submitHeaders || '{}', vars), '请求头');
}

/** 字段路径可以写几个备选，用 | 隔开：request_id|id */
function getPath(obj, p) {
  for (const one of String(p || '').split('|').map((x) => x.trim()).filter(Boolean)) {
    const v = getOne(obj, one);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

/** 原始返回记一份（不含 key），对接新厂商时排查字段用 */
function logRaw(kind, cfg, j) {
  try {
    let t = JSON.stringify(j);
    if (cfg.apiKey) t = t.split(cfg.apiKey).join('***');
    t = t.replace(/"data:[^"]{40,}"/g, '"data:…"').slice(0, 2000);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'custom-api.log'), `${new Date().toISOString()} ${kind} ${t}\n`);
  } catch {}
}

/** 结果地址和提交地址同一个域名时（中转站代理的文件），下载带上同样的鉴权头 */
function downloadHeaders(cfg, url) {
  try {
    if (new URL(url).host !== new URL(fill(cfg.submitUrl, { apiKey: cfg.apiKey })).host) return undefined;
    const h = headersOf(cfg, { apiKey: cfg.apiKey });
    delete h['Content-Type'];
    delete h['content-type'];
    return h;
  } catch {
    return undefined;
  }
}

const list = (s) => String(s || '').toLowerCase().split(/[,，\s]+/).filter(Boolean);

async function submit(cfg, vars, billing) {
  let url;
  let headers;
  let body;
  try {
    if (!cfg.submitUrl) throw new Error('还没填提交地址');
    url = fill(cfg.submitUrl, vars);
    body = fill(cfg.submitBody || '{}', vars);
    parseJSONField(body, '请求体');
    headers = headersOf(cfg, vars);
  } catch (e) {
    e.notSubmitted = true;
    throw e;
  }
  await billing?.onSubmitting?.();
  const res = await fetch(url, { method: 'POST', headers, body });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  logRaw('submit', cfg, j);
  return j;
}

/** 查一次任务：返回 { status: running|done|failed, json, error } */
async function pollOnce(cfg, taskId) {
  const vars = { apiKey: cfg.apiKey, taskId };
  if (!cfg.pollUrl) throw new Error('还没填查询地址');
  const h = headersOf(cfg, vars);
  delete h['Content-Type'];
  delete h['content-type'];
  const res = await fetch(fill(cfg.pollUrl, vars), { headers: h });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  logRaw('poll', cfg, j);
  const st = String(getPath(j, cfg.statusPath || 'status') ?? '').toLowerCase();
  if (list(cfg.successValues || 'succeeded,success,completed').includes(st)) return { status: 'done', json: j };
  if (list(cfg.failValues || 'failed,error,cancelled').includes(st)) {
    return { status: 'failed', remoteFailed: true, error: String(getPath(j, cfg.errorPath || 'error.message') || `任务失败（${st}）`) };
  }
  return { status: 'running' };
}

// ---------- 出视频 ----------
export async function videoSubmit(cfg, { model, prompt, images = [], videos = [], duration, ratio, resolution, billing }) {
  const vars = { apiKey: cfg.apiKey, model, prompt, duration: Math.round(duration || 5), ratio: ratio || '', resolution: resolution || '' };
  for (let i = 0; i < images.length; i++) vars[`image${i + 1}`] = await fileToDataUrl(images[i]);
  for (let i = 0; i < videos.length; i++) vars[`video${i + 1}`] = videos[i].url || '';
  const j = await submit(cfg, vars, billing);
  const taskId = getPath(j, cfg.taskIdPath || 'id');
  if (!taskId) throw new Error(`返回里找不到任务 ID（字段：${cfg.taskIdPath || 'id'}）`);
  return { taskId: String(taskId) };
}

export async function videoPoll(cfg, { taskId, outFile, onSpent }) {
  const r = await pollOnce(cfg, taskId);
  if (r.status !== 'done') return r;
  await onSpent?.();
  const url = getPath(r.json, cfg.videoUrlPath || 'video_url');
  if (!url) return { status: 'failed', error: `成功了但找不到视频地址（字段：${cfg.videoUrlPath}）` };
  await download(url, outFile, { headers: downloadHeaders(cfg, url) });
  return { status: 'done', file: outFile };
}

// ---------- 出图 ----------
const SIZES = { '9:16': [1080, 1920], '16:9': [1920, 1080], '1:1': [1440, 1440], '3:4': [1200, 1600], '4:3': [1600, 1200], '21:9': [2016, 864] };

/** 出图：提交 →（异步时轮询）→ 从结果里取图片地址或 base64 → 存到本地 */
export async function image(cfg, { model, prompt, refs = [], ratio = '1:1', outDir, name = 'img', billing }) {
  const [w, h] = SIZES[ratio] || SIZES['1:1'];
  const vars = { apiKey: cfg.apiKey, model, prompt, ratio, width: w, height: h, size: `${w}x${h}` };
  for (let i = 0; i < refs.length; i++) vars[`image${i + 1}`] = await fileToDataUrl(refs[i]);
  let result = await submit(cfg, vars, billing);
  const async = !!(cfg.taskIdPath && cfg.pollUrl);
  if (async) {
    const taskId = getPath(result, cfg.taskIdPath);
    if (!taskId) throw new Error(`返回里找不到任务 ID（字段：${cfg.taskIdPath}）`);
    const deadline = Date.now() + 6 * 60 * 1000;
    for (;;) {
      if (Date.now() > deadline) throw new Error('出图超过 6 分钟还没好');
      await sleep(Number(cfg.pollIntervalMs) || 3000);
      const r = await pollOnce(cfg, String(taskId));
      if (r.status === 'failed') throw Object.assign(new Error(r.error), { remoteFailed: true });
      if (r.status === 'done') {
        await billing?.onSpent?.();
        result = r.json;
        break;
      }
    }
  }
  const url = cfg.imageUrlPath ? getPath(result, cfg.imageUrlPath) : undefined;
  const b64 = cfg.imageB64Path ? getPath(result, cfg.imageB64Path) : undefined;
  if (url || b64) await billing?.onSpent?.();
  await ensureDir(outDir);
  const out = path.join(outDir, `${name}-${Date.now()}.png`);
  if (typeof url === 'string' && url) {
    if (url.startsWith('data:')) await fsp.writeFile(out, Buffer.from(url.split(',')[1], 'base64'));
    else await download(url, out);
  } else if (typeof b64 === 'string' && b64) {
    await fsp.writeFile(out, Buffer.from(b64.replace(/^data:[^,]+,/, ''), 'base64'));
  } else {
    throw new Error(`结果里找不到图片（地址字段：${cfg.imageUrlPath || '没填'}，base64 字段：${cfg.imageB64Path || '没填'}）`);
  }
  return [out];
}

export async function test(cfg, { kind } = {}) {
  if (!cfg.submitUrl) throw new Error('还没填提交地址');
  if (kind === 'video' && !cfg.pollUrl) throw new Error('出视频要填查询地址');
  if (cfg.taskIdPath && kind === 'image' && !cfg.pollUrl) throw new Error('填了任务 ID 字段就要填查询地址；同步接口把任务 ID 字段留空');
  headersOf(cfg, { apiKey: cfg.apiKey });
  parseJSONField(fill(cfg.submitBody || '{}', { prompt: 'x', model: 'x', duration: 5, width: 1, height: 1 }), '请求体');
  return '模板格式正确（没有实际提交，避免花钱）';
}
