// 统一入口：流程代码只认“某一步用哪个模型”，不关心是哪家厂商。
import path from 'node:path';
import { getProvider, loadSettings, resolveSlot } from '../settings.mjs';
import { failReservation, markReservation } from '../store.mjs';
import { parseJSONLoose, sleep } from '../util.mjs';
import * as ark from './ark.mjs';
import * as custom from './custom.mjs';
import * as dashscope from './dashscope.mjs';
import * as jimeng from './jimeng.mjs';
import * as kling from './kling.mjs';
import * as minimax from './minimax.mjs';
import * as mock from './mock.mjs';
import * as openai from './openai.mjs';

const DEFAULT_CAPS = {
  mock: { minDuration: 2, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true },
  ark: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true },
  jimeng: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: false },
  kling: { minDuration: 5, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' },
  dashscope: { minDuration: 2, maxDuration: 15, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' },
  minimax: { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: true },
  'custom-video': { minDuration: 4, maxDuration: 10, maxImageRefs: 1, maxVideoRefs: 0, firstFrame: true, refMode: 'firstFrame' },
};

/** 按模型能力把期望秒数归一化为实际提交/计费秒数（离散时长如海螺 6/10、可灵 5/10，或连续范围夹紧） */
export function normalizeDuration(seconds, caps) {
  const raw = Number(seconds) || 0;
  if (Array.isArray(caps?.durations) && caps.durations.length) {
    const allowed = [...caps.durations].map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    if (allowed.length) return allowed.find((x) => x >= raw) ?? allowed[allowed.length - 1];
  }
  const min = Number(caps?.minDuration) || 2;
  const max = Number(caps?.maxDuration) || 15;
  return Math.min(max, Math.max(min, raw || min));
}

/** 这个视频模型实际能用的能力（考虑了配置限制） */
export function videoCaps(provider, model) {
  const caps = { ...(DEFAULT_CAPS[provider.type] || DEFAULT_CAPS['custom-video']), ...(model.caps || {}) };
  if (provider.type === 'kling') {
    caps.durations = [5, 10];
    caps.minDuration = 5;
    caps.maxDuration = 10;
  } else if (provider.type === 'minimax') {
    if (/^MiniMax-H\d/i.test(model?.id || '')) {
      caps.minDuration = /-Max$/i.test(model.id) ? 5 : 4;
      caps.maxDuration = 15;
      delete caps.durations;
    } else {
      caps.durations = [6, 10];
      caps.minDuration = 6;
      caps.maxDuration = 10;
    }
  }
  if (provider.type === 'ark' && !provider.config.publicBaseUrl) caps.maxVideoRefs = 0;
  if (provider.type === 'custom-video' && !/\{\{\s*video1\s*\}\}/.test(provider.config.submitBody || '')) caps.maxVideoRefs = 0;
  return caps;
}

function need(resolved, slotLabel) {
  if (!resolved) throw new Error(`“${slotLabel}”这一步还没选模型，去“模型设置”里选一个`);
  return resolved;
}

/** 调对话/看图模型。json=true 时返回解析好的对象 */
export async function chatWith(slot, { messages, json = false, purpose, mockData, maxTokens }) {
  const { provider, model } = need(await resolveSlot(slot), slot === 'vision' ? '看懂画面' : '写和改');
  let r;
  if (provider.type === 'mock') r = await mock.chat({ purpose, mockData });
  else if (provider.type === 'openai' || provider.type === 'ark') {
    const cfg = { ...provider.config };
    if (provider.type === 'ark' && !cfg.baseUrl) cfg.baseUrl = 'https://ark.cn-beijing.volces.com/api/v3';
    r = await openai.chat(cfg, { model: model.id, messages, json, maxTokens });
  } else if (provider.type === 'dashscope' || provider.type === 'minimax') {
    const mod = provider.type === 'dashscope' ? dashscope : minimax;
    r = await openai.chat(mod.compatConfig(provider.config), { model: model.id, messages, json, maxTokens });
  } else throw new Error(`${provider.name} 不能用来对话`);
  return json ? parseJSONLoose(r.text) : r.text;
}

/** 按锁定的厂商和模型 ID 精确解析（不读取当前全局槽位，避免报价后换模） */
export async function resolveExactModel(providerId, modelId) {
  const provider = await getProvider(providerId);
  if (!provider) return null;
  const model = (provider.models || []).find((m) => m.id === modelId);
  if (!model) return null;
  return { provider, model };
}

/** 只有明确未提交/远端明确失败才返还；请求、解析和下载异常均保留可能费用。 */
export async function generateImage(params) {
  const { reservationId } = params;
  let submitted = false;
  const billing = {
    onSubmitting: async () => { await markReservation(reservationId, 'submitting'); submitted = true; },
    onSpent: () => markReservation(reservationId, 'spent'),
  };
  try {
    const result = await generateImageRequest({ ...params, billing });
    await markReservation(reservationId, 'spent');
    return result;
  } catch (e) {
    if (!submitted || e.notSubmitted || e.remoteFailed) await failReservation(reservationId);
    throw e;
  }
}

/** 出图，返回本地文件路径；即梦是异步任务，这里等它完成 */
async function generateImageRequest({ prompt, refs = [], ratio, resolution, outDir, name, label, state = {}, providerId, modelId, billing }) {
  const resolved = providerId && modelId ? await resolveExactModel(providerId, modelId) : await resolveSlot('image');
  if (!resolved) throw new Error(providerId && modelId ? '报价锁定的出图模型已不存在，请重新报价' : '“出图”这一步还没选模型，去“模型设置”里选一个');
  const { provider, model } = resolved;
  const cfg = provider.config;
  if (provider.type === 'mock') {
    await billing.onSubmitting();
    return { files: await mock.image({ prompt, outDir, name, ratio, label }), provider, model };
  }
  if (provider.type === 'openai' || provider.type === 'ark') {
    const c = { ...cfg, baseUrl: cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3' };
    return { files: await openai.image(c, { model: model.id, prompt, refs, ratio, outDir, name, billing }), provider, model };
  }
  if (provider.type === 'jimeng') {
    const sub = await jimeng.imageSubmit(cfg, { model: model.id, prompt, refs, ratio, resolution: '2k', canvasId: state.canvasId, billing });
    if (sub.canvasId) state.canvasId = sub.canvasId;
    const deadline = Date.now() + 6 * 60 * 1000;
    while (Date.now() < deadline) {
      const r = await jimeng.poll(cfg, { taskId: sub.taskId, outDir });
      if (r.status === 'done') return { files: r.files, provider, model };
      if (r.status === 'failed') throw Object.assign(new Error(r.error), { remoteFailed: r.remoteFailed });
      await sleep(5000);
    }
    throw new Error('即梦出图超时，稍后在即梦画布里查看');
  }
  if (provider.type === 'kling' || provider.type === 'dashscope' || provider.type === 'minimax') {
    const mod = { kling, dashscope, minimax }[provider.type];
    return { files: await mod.image(cfg, { model: model.id, prompt, refs, ratio, outDir, name, billing }), provider, model };
  }
  if (provider.type === 'custom-image') {
    return { files: await custom.image(cfg, { model: model.id, prompt, refs, ratio, outDir, name, billing }), provider, model };
  }
  throw new Error(`${provider.name} 不能出图`);
}

/** 提交视频任务。返回 { taskId, canvasId? } */
export async function submitVideo(provider, model, params) {
  const cfg = provider.config;
  const duration = normalizeDuration(params.duration, videoCaps(provider, model));
  const norm = { ...params, duration, billing: { onSubmitting: params.onSubmitting, onSpent: params.onSpent } };
  switch (provider.type) {
    case 'mock':
      await params.onSubmitting?.();
      return mock.videoSubmit(norm);
    case 'ark':
      return ark.videoSubmit(cfg, { ...norm, model: model.id });
    case 'jimeng':
      return jimeng.videoSubmit(cfg, { ...norm, model: model.id });
    case 'custom-video':
      return custom.videoSubmit(cfg, { ...norm, model: model.id });
    case 'kling':
      return kling.videoSubmit(cfg, { ...norm, model: model.id });
    case 'dashscope':
      return dashscope.videoSubmit(cfg, { ...norm, model: model.id });
    case 'minimax':
      return minimax.videoSubmit(cfg, { ...norm, model: model.id });
    default:
      throw new Error(`${provider.name} 不能出视频`);
  }
}

/** 查视频任务；完成时文件已下载到 outFile */
export async function pollVideo(providerId, { taskId, outFile, onSpent }) {
  const provider = await getProvider(providerId);
  if (!provider) return { status: 'failed', error: '这个任务用的模型已被删除' };
  const cfg = provider.config;
  switch (provider.type) {
    case 'mock':
      return mock.videoPoll({ taskId, outFile, onSpent });
    case 'ark':
      return ark.videoPoll(cfg, { taskId, outFile, onSpent });
    case 'custom-video':
      return custom.videoPoll(cfg, { taskId, outFile, onSpent });
    case 'kling':
      return kling.videoPoll(cfg, { taskId, outFile, onSpent });
    case 'dashscope':
      return dashscope.videoPoll(cfg, { taskId, outFile, onSpent });
    case 'minimax':
      return minimax.videoPoll(cfg, { taskId, outFile, onSpent });
    case 'jimeng': {
      const dir = path.join(path.dirname(outFile), `.jimeng-${path.basename(outFile, path.extname(outFile))}`);
      const r = await jimeng.poll(cfg, { taskId, outDir: dir });
      if (r.status !== 'done') return r;
      await onSpent?.();
      const fsp = await import('node:fs/promises');
      await fsp.rename(r.files[0], outFile);
      await fsp.rm(dir, { recursive: true, force: true });
      return { status: 'done', file: outFile, credits: r.credits };
    }
    default:
      return { status: 'failed', error: '不支持的厂商' };
  }
}

/** 转台词；没接“听台词”时返回 null */
export async function transcribe(file) {
  const resolved = await resolveSlot('asr');
  if (!resolved) return null;
  const { provider, model } = resolved;
  if (provider.type === 'mock') return mock.asr();
  if (provider.type === 'openai') return openai.asr(provider.config, { model: model.id, file });
  if (provider.type === 'jimeng') return jimeng.transcribe(provider.config, { file });
  throw new Error(`${provider.name} 不能转台词`);
}

/** 报价：按模型单价算；即梦优先用 CLI 实时报价 */
export async function quoteOne(provider, model, { seconds = 0, count = 1, resolution, refSeconds = 0 }) {
  const s = await loadSettings();
  if (provider.type === 'jimeng') {
    // 即梦按积分实时报价；报不出来就不让提交，免得显示 0 元却实际扣分
    let e;
    try {
      e = await jimeng.estimate(provider.config, { model: model.id, duration: seconds || undefined, resolution, count: seconds ? undefined : count });
    } catch (err) {
      throw new Error(`即梦报价失败：${err.message}`);
    }
    if (!e) throw new Error('即梦报价失败：没有返回积分数');
    return { amount: e.amount, unit: '积分', live: true };
  }
  const p = Number(model.price) || 0;
  // 有的厂商（MiniMax H3）连传进去的参考视频也按秒收钱：refPrice 是参考视频每秒的单价
  const ref = (Number(model.refPrice) || 0) * (Number(refSeconds) || 0);
  const amount = ({ second: p * seconds, minute: (p * seconds) / 60, image: p * count, call: p }[model.priceUnit || 'call'] ?? p) + ref;
  return { amount: Math.round(amount * 100) / 100, unit: s.budget.unit, live: false, unpriced: !p && provider.type !== 'mock' && !isSelfHosted(provider) };
}

/** 接口地址在本机（自部署的服务，经端口转发连过来的也算）：不花钱，单价 0 不算“没填单价” */
export function isSelfHosted(provider) {
  const c = provider.config || {};
  return [c.baseUrl, c.submitUrl].some((u) => /^https?:\/\/(127\.\d+\.\d+\.\d+|localhost|\[::1\])(:\d+)?(\/|$)/i.test(String(u || '')));
}

export async function testProvider(providerId, modelId, kind) {
  const provider = await getProvider(providerId);
  if (!provider) throw new Error('找不到这个厂商');
  const cfg = { ...provider.config };
  switch (provider.type) {
    case 'mock':
      return mock.test();
    case 'openai':
      return openai.test(cfg, { model: modelId, kind });
    case 'ark':
      if (kind === 'video') return ark.test(cfg);
      return openai.test({ ...cfg, baseUrl: cfg.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3' }, { model: modelId, kind });
    case 'jimeng':
      return jimeng.test(cfg);
    case 'kling':
      return kling.test(cfg);
    case 'dashscope':
      return dashscope.test(cfg, { model: modelId, kind });
    case 'minimax':
      return minimax.test(cfg, { model: modelId, kind });
    case 'custom-video':
    case 'custom-image':
      return custom.test(cfg, { kind });
    default:
      throw new Error('不支持的厂商');
  }
}

/** 读厂商接口上的模型列表 */
export async function listRemoteModels(providerId) {
  const provider = await getProvider(providerId);
  if (!provider) throw new Error('找不到这个厂商');
  if (provider.type === 'openai' || provider.type === 'ark') return openai.listModels({ ...provider.config, baseUrl: provider.config.baseUrl || 'https://ark.cn-beijing.volces.com/api/v3' });
  if (provider.type === 'dashscope') return dashscope.listModels(provider.config);
  if (provider.type === 'minimax') return minimax.listModels(provider.config);
  throw new Error('这种厂商不能自动读取模型');
}

export { jimeng };
