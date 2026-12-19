// 火山方舟 Seedance 视频任务接口（异步：提交 → 轮询 → 下载）。
// 对话、看图、出图走 OpenAI 兼容格式，见 openai.mjs。
// 注意：参数格式按方舟公开文档编写，拿到真 Key 后需要联调确认。
import { download, fileToDataUrl } from '../util.mjs';
import { httpError } from './openai.mjs';

function base(cfg) {
  const u = String(cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3').replace(/\/+$/, '');
  return u;
}
function headers(cfg) {
  if (!cfg.apiKey) throw new Error('还没填 API Key');
  return { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' };
}

/**
 * images: 本地图片路径（转 data URL）
 * videos: [{ url }] 参考视频必须是公网地址；没有公网地址时由上层改用截图参考
 */
export async function videoSubmit(cfg, { model, prompt, images = [], videos = [], firstFrame, duration, ratio, resolution, billing }) {
  const content = [{ type: 'text', text: prompt }];
  if (firstFrame) {
    content.push({ type: 'image_url', image_url: { url: await fileToDataUrl(firstFrame) }, role: 'first_frame' });
  }
  for (const f of images) content.push({ type: 'image_url', image_url: { url: await fileToDataUrl(f) }, role: 'reference_image' });
  for (const v of videos) if (v.url) content.push({ type: 'video_url', video_url: { url: v.url }, role: 'reference_video' });
  const body = { model, content, watermark: false };
  if (duration) body.duration = Math.round(duration);
  if (ratio) body.ratio = ratio;
  if (resolution) body.resolution = resolution;
  const h = headers(cfg);
  await billing?.onSubmitting?.();
  const res = await fetch(`${base(cfg)}/contents/generations/tasks`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (!j.id) throw new Error('方舟没有返回任务 ID');
  return { taskId: j.id };
}

export async function videoPoll(cfg, { taskId, outFile, onSpent }) {
  const res = await fetch(`${base(cfg)}/contents/generations/tasks/${encodeURIComponent(taskId)}`, { headers: headers(cfg) });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  const st = String(j.status || '').toLowerCase();
  if (st === 'succeeded') {
    await onSpent?.();
    const url = j.content?.video_url;
    if (!url) return { status: 'failed', error: '任务成功但没有视频地址' };
    await download(url, outFile);
    return { status: 'done', file: outFile, usage: j.usage };
  }
  if (['failed', 'cancelled', 'expired'].includes(st)) {
    return { status: 'failed', remoteFailed: true, error: j.error?.message || `任务${st === 'cancelled' ? '被取消' : st === 'expired' ? '已过期' : '失败'}` };
  }
  return { status: 'running' };
}

export async function test(cfg) {
  const res = await fetch(`${base(cfg)}/contents/generations/tasks?page_size=1`, { headers: headers(cfg) });
  if (res.status === 401 || res.status === 403) throw await httpError(res);
  if (!res.ok && res.status !== 404) throw await httpError(res);
  return '地址和 Key 可以用（出视频没有实际测试，避免花钱）';
}
