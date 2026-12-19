// 可灵开放平台：Access Key + Secret Key 签 JWT。出视频（图生视频 / 文生视频）、出图。
// 接口：POST /v1/videos/{image2video|text2video}，GET 同路径/{task_id}；POST /v1/images/generations，GET /v1/images/generations/{task_id}
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { download, ensureDir, sleep } from '../util.mjs';
import { httpError } from './openai.mjs';

const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

/** 可灵要求的 JWT：HS256，iss = Access Key，30 分钟有效 */
export function jwt(accessKey, secretKey, now = Math.floor(Date.now() / 1000)) {
  if (!accessKey || !secretKey) throw new Error('还没填可灵的 Access Key 和 Secret Key');
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iss: accessKey, exp: now + 1800, nbf: now - 5 }));
  const sig = b64url(crypto.createHmac('sha256', secretKey).update(`${head}.${body}`).digest());
  return `${head}.${body}.${sig}`;
}

const base = (cfg) => String(cfg.baseUrl || 'https://api-beijing.klingai.com').replace(/\/+$/, '');

async function call(cfg, method, p, body, billing) {
  const headers = { Authorization: `Bearer ${jwt(cfg.accessKey, cfg.secretKey)}`, 'Content-Type': 'application/json' };
  await billing?.onSubmitting?.();
  const res = await fetch(`${base(cfg)}${p}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw await httpError(res);
  const j = await res.json();
  if (j.code !== undefined && Number(j.code) !== 0) throw new Error(`可灵：${j.message || `错误码 ${j.code}`}`);
  return j.data || {};
}

/** 可灵要的是纯 base64（不带 data: 前缀） */
const b64 = async (file) => (await fsp.readFile(file)).toString('base64');

/** 可灵只支持 5 秒和 10 秒 */
export const klingSeconds = (d) => (Number(d) > 5 ? '10' : '5');
const RATIOS = ['16:9', '9:16', '1:1'];
const IMAGE_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9'];

export async function videoSubmit(cfg, { model, prompt, images = [], firstFrame, duration, ratio, billing }) {
  const first = firstFrame || images[0];
  const common = { model_name: model, prompt: String(prompt || '').slice(0, 2500), mode: cfg.mode === 'pro' ? 'pro' : 'std', duration: klingSeconds(duration) };
  if (first) {
    const d = await call(cfg, 'POST', '/v1/videos/image2video', { ...common, image: await b64(first) }, billing);
    return { taskId: JSON.stringify({ kind: 'image2video', id: d.task_id }) };
  }
  const d = await call(cfg, 'POST', '/v1/videos/text2video', { ...common, aspect_ratio: RATIOS.includes(ratio) ? ratio : '9:16' }, billing);
  return { taskId: JSON.stringify({ kind: 'text2video', id: d.task_id }) };
}

function statusOf(d) {
  const st = String(d.task_status || '').toLowerCase();
  if (st === 'succeed' || st === 'succeeded') return 'done';
  if (st === 'failed') return 'failed';
  return 'running';
}

export async function videoPoll(cfg, { taskId, outFile, onSpent }) {
  const { kind, id } = JSON.parse(taskId);
  const d = await call(cfg, 'GET', `/v1/videos/${kind}/${id}`);
  const st = statusOf(d);
  if (st === 'failed') return { status: 'failed', remoteFailed: true, error: `可灵：${d.task_status_msg || '生成失败'}` };
  if (st !== 'done') return { status: 'running' };
  await onSpent?.();
  const url = d.task_result?.videos?.[0]?.url;
  if (!url) return { status: 'failed', error: '可灵说成功了，但没给视频地址' };
  await download(url, outFile);
  return { status: 'done', file: outFile };
}

export async function image(cfg, { model, prompt, refs = [], ratio, outDir, name = 'img', billing }) {
  const body = { model_name: model, prompt: String(prompt || '').slice(0, 2500), n: 1, aspect_ratio: IMAGE_RATIOS.includes(ratio) ? ratio : '1:1' };
  if (refs[0]) body.image = await b64(refs[0]); // 可灵出图只接一张参考图
  const { task_id: id } = await call(cfg, 'POST', '/v1/images/generations', body, billing);
  const deadline = Date.now() + 6 * 60 * 1000;
  while (Date.now() < deadline) {
    await sleep(Number(cfg.pollIntervalMs) || 3000);
    const d = await call(cfg, 'GET', `/v1/images/generations/${id}`);
    const st = statusOf(d);
    if (st === 'failed') throw Object.assign(new Error(`可灵：${d.task_status_msg || '出图失败'}`), { remoteFailed: true });
    if (st === 'done') {
      await billing?.onSpent?.();
      const url = d.task_result?.images?.[0]?.url;
      if (!url) throw new Error('可灵说成功了，但没给图片地址');
      await ensureDir(outDir);
      const out = path.join(outDir, `${name}-${Date.now()}.png`);
      await download(url, out);
      return [out];
    }
  }
  throw new Error('可灵出图超过 6 分钟还没好');
}

/** 测连接：查一个不存在的任务，Key 不对会 401，对的话只会说任务不存在（不花钱） */
export async function test(cfg) {
  const res = await fetch(`${base(cfg)}/v1/videos/text2video/rs-connectivity-check`, { headers: { Authorization: `Bearer ${jwt(cfg.accessKey, cfg.secretKey)}` } });
  if (res.status === 401 || res.status === 403) throw await httpError(res);
  return 'Key 可以用（没有实际生成，避免花钱）';
}
