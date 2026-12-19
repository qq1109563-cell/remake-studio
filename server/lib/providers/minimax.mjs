// MiniMax 开放平台：对话和看图走 OpenAI 兼容接口（/v1/chat/completions）。
// 出视频：H3 系列走 V2（POST /v2/video_generation，GET /v2/query/video_generation/{id}），支持首帧或多模态参考（参考图 + 参考视频）。
//         海螺 2.x 走 V1（POST /v1/video_generation，GET /v1/query/video_generation?task_id=，再用 file_id 换下载地址）。
// 出图：H3-Image 走 /v1/images/generations 和 /v1/images/edits（带参考图）。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { download, ensureDir, fileToDataUrl } from '../util.mjs';
import * as openai from './openai.mjs';

const { httpError } = openai;
const base = (cfg) => String(cfg.baseUrl || 'https://api.minimax.cn').replace(/\/+$/, '');
export const compatConfig = (cfg) => ({ ...cfg, baseUrl: `${base(cfg)}/v1` });
const isV2 = (model) => /^MiniMax-H\d/i.test(model);
/** 请求体总共不能超过 64 MB；base64 会放大约 1/3，参考视频超过 40 MB 就不带了 */
const MAX_INLINE = 40 * 1024 * 1024;

async function call(cfg, method, p, body, billing) {
  if (!cfg.apiKey) throw new Error('还没填 MiniMax 的 API Key');
  await billing?.onSubmitting?.();
  const res = await fetch(`${base(cfg)}${p}`, {
    method,
    headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (j.type === 'error' || j.error?.message) throw new Error(`MiniMax：${j.error?.message || '请求失败'}`);
  if (j.base_resp && Number(j.base_resp.status_code) !== 0) throw new Error(`MiniMax：${j.base_resp.status_msg || `错误码 ${j.base_resp.status_code}`}`);
  return j;
}

const RES = { '480p': '480P', '720p': '768P', '768p': '768P', '1080p': '768P', '2k': '2K' };
const RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

/** H3 时长 4–15 秒（Max 5–15），整数 */
export const h3Seconds = (model, d) => Math.max(/-Max$/i.test(model) ? 5 : 4, Math.min(15, Math.round(Number(d) || 5)));
/** 海螺 2.x 只有 6 秒和 10 秒 */
export const hailuoSeconds = (d) => (Number(d) > 6 ? 10 : 6);

export async function videoSubmit(cfg, { model, prompt, images = [], videos = [], firstFrame, duration, ratio, resolution, billing }) {
  const text = String(prompt || '').slice(0, isV2(model) ? 7000 : 2000);
  if (!isV2(model)) {
    const first = firstFrame || images[0];
    const body = { model, prompt: text, duration: hailuoSeconds(duration), resolution: resolution === '1080p' ? '1080P' : '768P', prompt_optimizer: false };
    if (first) body.first_frame_image = await fileToDataUrl(first);
    const j = await call(cfg, 'POST', '/v1/video_generation', body, billing);
    if (!j.task_id) throw new Error('MiniMax 没有返回任务编号');
    return { taskId: `v1:${j.task_id}` };
  }
  const content = [{ type: 'text', text }];
  let res = RES[String(resolution || '').toLowerCase()] || '768P';
  if (res === '2K' && !/^MiniMax-H3$/i.test(model)) res = '768P';
  if (res === '480P' && /^MiniMax-H3$/i.test(model)) res = '768P';
  const body = { model, content, resolution: res, duration: h3Seconds(model, duration), generate_audio: String(cfg.audio ?? '1') !== '0', aigc_watermark: false };
  if (firstFrame) {
    // 首帧模式和参考模式不能混用
    content.push({ type: 'image_url', image_url: { url: await fileToDataUrl(firstFrame) }, role: 'first_frame' });
    body.ratio = 'adaptive';
  } else {
    for (const f of images.slice(0, 9)) content.push({ type: 'image_url', image_url: { url: await fileToDataUrl(f) }, role: 'reference_image' });
    let inline = 0;
    for (const v of videos.slice(0, 3)) {
      if (v.url) content.push({ type: 'video_url', video_url: { url: v.url }, role: 'reference_video' });
      else if (v.path) {
        const size = (await fsp.stat(v.path)).size;
        if (inline + size > MAX_INLINE) continue;
        inline += size;
        content.push({ type: 'video_url', video_url: { url: await fileToDataUrl(v.path) }, role: 'reference_video' });
      }
    }
    body.ratio = RATIOS.includes(ratio) ? ratio : '9:16'; // Lite 不支持 adaptive，统一给具体比例
  }
  const j = await call(cfg, 'POST', '/v2/video_generation', body, billing);
  const id = j.task_id || j.task?.id;
  if (!id) throw new Error('MiniMax 没有返回任务编号');
  return { taskId: `v2:${id}` };
}

export async function videoPoll(cfg, { taskId, outFile, onSpent }) {
  const [ver, id] = String(taskId).includes(':') ? String(taskId).split(/:(.+)/) : ['v2', taskId];
  if (ver === 'v1') {
    const j = await call(cfg, 'GET', `/v1/query/video_generation?task_id=${encodeURIComponent(id)}`);
    const st = String(j.status || '').toLowerCase();
    if (st === 'fail' || st === 'failed') return { status: 'failed', remoteFailed: true, error: `MiniMax：${j.base_resp?.status_msg || '生成失败'}` };
    if (st !== 'success' || !j.file_id) return { status: 'running' };
    await onSpent?.();
    const f = await call(cfg, 'GET', `/v1/files/retrieve?file_id=${encodeURIComponent(j.file_id)}`);
    const url = f.file?.download_url || f.download_url;
    if (!url) return { status: 'failed', error: 'MiniMax 说成功了，但没给下载地址' };
    await download(url, outFile);
    return { status: 'done', file: outFile };
  }
  const j = await call(cfg, 'GET', `/v2/query/video_generation/${encodeURIComponent(id)}`);
  const t = j.task || j;
  const st = String(t.status || '').toLowerCase();
  if (st === 'failed' || st === 'cancelled') return { status: 'failed', remoteFailed: true, error: `MiniMax：${t.error?.message || (st === 'cancelled' ? '任务被取消' : '生成失败')}` };
  if (st !== 'succeeded') return { status: 'running' };
  await onSpent?.();
  const url = t.content?.url;
  if (!url) return { status: 'failed', error: 'MiniMax 说成功了，但没给视频地址' };
  await download(url, outFile);
  return { status: 'done', file: outFile, usage: t.usage };
}

export async function image(cfg, { model, prompt, refs = [], ratio, outDir, name = 'img', billing }) {
  const body = { model, prompt, n: 1, response_format: 'url', output_format: 'jpeg', area: '2K' };
  if (ratio && /^\d+:\d+$/.test(ratio)) body.aspect_ratio = ratio;
  let j;
  if (refs.length) {
    body.images = [];
    for (const f of refs.slice(0, 16)) body.images.push({ image_url: await fileToDataUrl(f) });
    j = await call(cfg, 'POST', '/v1/images/edits', body, billing);
  } else {
    j = await call(cfg, 'POST', '/v1/images/generations', body, billing);
  }
  const item = (j.data || []).find((x) => x.url || x.b64_json);
  if (!item) throw new Error(`MiniMax 没有返回图片${j.data?.[0]?.error?.message ? `：${j.data[0].error.message}` : ''}`);
  await billing?.onSpent?.();
  await ensureDir(outDir);
  const out = path.join(outDir, `${name}-${Date.now()}.jpg`);
  if (item.b64_json) await fsp.writeFile(out, Buffer.from(item.b64_json, 'base64'));
  else await download(item.url, out);
  return [out];
}

export async function test(cfg, { model, kind }) {
  if (kind === 'chat' || kind === 'vision') return openai.test(compatConfig(cfg), { model, kind });
  // 查一个不存在的任务：Key 不对会 401，对的话只会说任务不存在（不花钱）
  const res = await fetch(`${base(cfg)}/v2/query/video_generation/0`, { headers: { Authorization: `Bearer ${cfg.apiKey}` } });
  if (res.status === 401 || res.status === 403) throw await httpError(res);
  return 'Key 可以用（没有实际生成，避免花钱）';
}

export const listModels = (cfg) => openai.listModels(compatConfig(cfg));
