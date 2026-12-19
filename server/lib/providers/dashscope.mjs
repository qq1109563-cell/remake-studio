// 阿里云百炼（DashScope）：对话和看图走 OpenAI 兼容接口；出视频（万相）、出图（万相 / Qwen-Image）走原生接口。
// 出视频：POST /api/v1/services/aigc/video-generation/video-synthesis（异步，X-DashScope-Async: enable），GET /api/v1/tasks/{task_id}
// 出图：qwen-image、wan2.6 及以后用同步的 multimodal-generation（可带 1–3 张参考图）；更早的万相文生图用异步 image-synthesis。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { download, ensureDir, fileToDataUrl, sleep } from '../util.mjs';
import * as openai from './openai.mjs';

const { httpError } = openai;
const base = (cfg) => String(cfg.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');
/** 对话用的 OpenAI 兼容地址 */
export const compatConfig = (cfg) => ({ ...cfg, baseUrl: `${base(cfg)}/compatible-mode/v1` });

function headers(cfg, extra = {}) {
  if (!cfg.apiKey) throw new Error('还没填百炼的 API Key');
  return { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json', ...extra };
}

async function call(cfg, method, p, body, extra, billing) {
  const h = headers(cfg, extra);
  await billing?.onSubmitting?.();
  const res = await fetch(`${base(cfg)}${p}`, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (j.code && !j.output) throw new Error(`百炼：${j.message || j.code}`);
  return j;
}

const RES = { '480p': '480P', '720p': '720P', '1080p': '1080P' };
/** 万相 2.5 起时长可调；2.2 及以前固定 5 秒，传了时长反而会报错 */
const durationAdjustable = (model) => /wan(\d+)\.(\d+)/.test(model) && Number(RegExp.$1) * 10 + Number(RegExp.$2) >= 25;
/** 按比例和清晰度给出“宽*高”（文生视频用） */
function sizeOf(ratio, resolution) {
  const short = { '480p': 480, '720p': 720, '1080p': 1080 }[resolution] || 720;
  const [a, b] = String(ratio || '9:16').split(':').map(Number);
  const even = (n) => Math.round(n / 2) * 2;
  return a >= b ? `${even((short * a) / b)}*${short}` : `${short}*${even((short * b) / a)}`;
}

export async function videoSubmit(cfg, { model, prompt, images = [], firstFrame, duration, ratio, resolution, billing }) {
  const first = firstFrame || images[0];
  const parameters = { prompt_extend: false, watermark: false };
  if (durationAdjustable(model)) parameters.duration = Math.round(duration || 5);
  const input = { prompt: String(prompt || '').slice(0, 1500) };
  if (/t2v/.test(model) || !first) {
    parameters.size = sizeOf(ratio, resolution);
  } else {
    input.img_url = await fileToDataUrl(first);
    // 万相 2.6 只有 720P / 1080P
    if (RES[resolution]) parameters.resolution = /wan2\.[6-9]|wan[3-9]/.test(model) && RES[resolution] === '480P' ? '720P' : RES[resolution];
  }
  const j = await call(cfg, 'POST', '/api/v1/services/aigc/video-generation/video-synthesis', { model, input, parameters }, { 'X-DashScope-Async': 'enable' }, billing);
  const id = j.output?.task_id;
  if (!id) throw new Error('百炼没有返回任务编号');
  return { taskId: id };
}

async function task(cfg, id) {
  const j = await call(cfg, 'GET', `/api/v1/tasks/${id}`);
  const o = j.output || {};
  const st = String(o.task_status || '').toUpperCase();
  if (st === 'SUCCEEDED') return { status: 'done', output: o };
  if (['FAILED', 'CANCELED', 'UNKNOWN'].includes(st)) return { status: 'failed', remoteFailed: st !== 'UNKNOWN', error: `百炼：${o.message || o.code || st}` };
  return { status: 'running' };
}

export async function videoPoll(cfg, { taskId, outFile, onSpent }) {
  const r = await task(cfg, taskId);
  if (r.status !== 'done') return r;
  await onSpent?.();
  if (!r.output.video_url) return { status: 'failed', error: '百炼说成功了，但没给视频地址' };
  await download(r.output.video_url, outFile);
  return { status: 'done', file: outFile };
}

const SIZES = { '1:1': '1328*1328', '9:16': '1080*1920', '16:9': '1920*1080', '3:4': '1200*1600', '4:3': '1600*1200', '21:9': '2016*864' };
/** 旧的万相文生图（2.5 及以前）走异步接口 */
const asyncImage = (model) => /^wanx/.test(model) || /^wan2\.[0-5]-t2i/.test(model);

export async function image(cfg, { model, prompt, refs = [], ratio, outDir, name = 'img', billing }) {
  const size = SIZES[ratio] || SIZES['1:1'];
  let url;
  if (asyncImage(model)) {
    const j = await call(cfg, 'POST', '/api/v1/services/aigc/text2image/image-synthesis', { model, input: { prompt }, parameters: { size, n: 1, prompt_extend: false, watermark: false } }, { 'X-DashScope-Async': 'enable' }, billing);
    const id = j.output?.task_id;
    if (!id) throw new Error('百炼没有返回任务编号');
    const deadline = Date.now() + 6 * 60 * 1000;
    for (;;) {
      if (Date.now() > deadline) throw new Error('百炼出图超过 6 分钟还没好');
      await sleep(Number(cfg.pollIntervalMs) || 3000);
      const r = await task(cfg, id);
      if (r.status === 'failed') throw Object.assign(new Error(r.error), { remoteFailed: r.remoteFailed });
      if (r.status === 'done') {
        await billing?.onSpent?.();
        url = r.output.results?.find((x) => x.url)?.url;
        break;
      }
    }
  } else {
    // 同步出图：参考图在前、文字在后，最多 3 张参考图
    const content = [];
    for (const f of refs.slice(0, 3)) content.push({ image: await fileToDataUrl(f) });
    content.push({ text: prompt });
    const j = await call(cfg, 'POST', '/api/v1/services/aigc/multimodal-generation/generation', {
      model,
      input: { messages: [{ role: 'user', content }] },
      parameters: { n: 1, size, watermark: false, prompt_extend: false },
    }, undefined, billing);
    url = j.output?.choices?.[0]?.message?.content?.find((c) => c.image)?.image;
  }
  if (!url) throw new Error('百炼没有返回图片');
  await billing?.onSpent?.();
  await ensureDir(outDir);
  const out = path.join(outDir, `${name}-${Date.now()}.png`);
  if (url.startsWith('data:')) await fsp.writeFile(out, Buffer.from(url.split(',')[1], 'base64'));
  else await download(url, out);
  return [out];
}

export async function test(cfg, { model, kind }) {
  if (kind === 'chat' || kind === 'vision') return openai.test(compatConfig(cfg), { model, kind });
  await openai.test(compatConfig(cfg), { model: '', kind: 'image' });
  return 'Key 可以用（没有实际生成，避免花钱）';
}

export const listModels = (cfg) => openai.listModels(compatConfig(cfg));
