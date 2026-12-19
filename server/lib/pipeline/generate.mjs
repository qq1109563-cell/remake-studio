// 生成：先报价，用户确认后排队；每个镜头 提交 → 轮询 → 下载；服务重启后接着查。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadSettings, resolveSlot } from '../settings.mjs';
import { generateImage, normalizeDuration, pollVideo, quoteOne, resolveExactModel, submitVideo, videoCaps } from '../providers/index.mjs';
import { composeFramePrompt, composeImagePrompt, composeVideoPrompt, swappedItem } from '../prompts.mjs';
import { extractClip, extractFrame } from '../ffmpeg.mjs';
import { PROJECTS_DIR, newId, sleep } from '../util.mjs';
import { ensureAdapted } from './adapt.mjs';
import { partPrompt, partRefs, partSeconds, partsOf, shotsOf, spanOf } from './whole.mjs';
import { composeFinal, missingText } from './compose.mjs';
import { failReservation, getProject, inspectProject, listProjects, markReservation, projectDir, projectPath, readLedger, reconcileReservations, relPath, releaseReservation, reserveBudget, settleReservation, spentToday, updateProject } from '../store.mjs';

const quotes = new Map();
const confirmingQuotes = new Set();
const activePictures = new Set();
const QUOTE_TTL = 15 * 60 * 1000;

export function quoteOverlap(project, shots, parts, caps) {
  const shotIds = new Set(shots || []);
  const planned = partsOf(project, caps || { minDuration: 2, maxDuration: 15 });
  return planned.some((part) => (parts || []).includes(part.id) && part.shotIds.some((id) => shotIds.has(id)));
}
export function quoteItemsOverlap(items = []) {
  const shots = new Set(items.filter((x) => x.kind === 'shot').map((x) => x.id));
  return items.some((x) => x.kind === 'part' && (x.shotIds || []).some((id) => shots.has(id)));
}
/** 仅供离线回归注入旧报价，生产流程不会调用。 */
export function __testInjectQuote(quoteId, quote) {
  quotes.set(quoteId, { ...quote, createdAt: quote.createdAt || Date.now() });
}

const hashObj = (o) => crypto.createHash('sha1').update(JSON.stringify(o)).digest('hex').slice(0, 20);

function configFingerprint(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  const entries = Object.keys(cfg)
    .sort()
    .map((k) => {
      const v = cfg[k];
      if (v === undefined || v === null || v === '') return [k, null];
      if (/key|secret|token|password|cookie/i.test(k)) {
        return [k, crypto.createHash('sha256').update(String(v)).digest('hex').slice(0, 16)];
      }
      return [k, String(v)];
    });
  return hashObj(entries);
}

function modelFingerprint(provider, model) {
  return hashObj([
    provider.id,
    provider.type,
    model.id,
    Number(model.price) || 0,
    Number(model.refPrice) || 0,
    model.priceUnit || 'call',
    configFingerprint(provider.config),
    provider.type === 'kling' ? provider.config?.mode || 'std' : null,
    provider.type === 'minimax' ? String(provider.config?.audio ?? '1') : null,
    model.kinds?.includes('video') ? videoCaps(provider, model) : null,
  ]);
}

function itemFingerprint(p, item, provider, model) {
  const mf = modelFingerprint(provider, model);
  if (item.kind === 'part') {
    const caps = videoCaps(provider, model);
    const part = (p.parts || []).find((x) => x.id === item.id) || partsOf(p, caps).find((x) => x.id === item.id);
    if (!part) return null;
    const refs = partRefs(p, part, provider, caps);
    const first = p.shots.find((s) => s.id === part.shotIds[0]);
    const prompt = partPrompt(p, part, refs, caps);
    const seconds = partSeconds(p, part, caps);
    return hashObj(['part', p.output?.genMode || 'whole', part.id, part.shotIds, mf, p.output.ratio, p.output.resolution, !!p.output.useOriginalMotion, seconds, prompt, refs.video?.path || null, refs.video?.url || null, refs.images.map((r) => r.path), first?.frame?.file || null, first?.frame?.sig || null]);
  }
  if (item.kind === 'shot') {
    const shot = p.shots.find((s) => s.id === item.id);
    if (!shot) return null;
    const caps = videoCaps(provider, model);
    const refs = refsFor(p, shot, provider, caps);
    const prompt = promptFor(p, shot, refs);
    const seconds = genSeconds(shot, caps);
    return hashObj(['shot', p.output?.genMode || 'shots', shot.id, mf, p.output.ratio, p.output.resolution, !!p.output.useOriginalMotion, seconds, prompt, refs.video?.path || null, refs.video?.url || null, refs.images.map((r) => r.path), shot.frame?.file || null, shot.frame?.sig || null]);
  }
  if (item.kind === 'frame') {
    const shot = p.shots.find((s) => s.id === item.id);
    if (!shot) return null;
    const plan = framePlan(p, shot);
    return hashObj(['frame', shot.id, mf, p.output.ratio, plan.sig, plan.prompt, plan.refs.map((r) => r.path)]);
  }
  if (item.kind === 'cast' || item.kind === 'scene') {
    const list = item.kind === 'cast' ? p.cast : p.scenes;
    const x = list.find((y) => y.id === item.id);
    if (!x) return null;
    const prompt = composeImagePrompt(p, x, item.kind);
    const ratio = item.kind === 'cast' ? '3:4' : p.output.ratio === '9:16' ? '16:9' : p.output.ratio;
    const refs = x.image ? [projectPath(p.id, x.image)] : [];
    return hashObj([item.kind, x.id, mf, ratio, prompt, refs]);
  }
  return null;
}

/** 镜头实际要生成的秒数：按原镜头时长取整，再按模型实际档位归一化 */
export function genSeconds(shot, caps) {
  const want = Math.ceil(shot.duration || shot.end - shot.start || 4);
  return normalizeDuration(want, caps);
}

/** 这个镜头会带哪些参考（视频参考只在复刻、开关打开、模型支持时用） */
export function refsFor(project, shot, provider, caps) {
  const refs = { video: null, images: [] };
  if (project.mode === 'remake' && project.output.useOriginalMotion && caps.maxVideoRefs > 0 && shot.clip) {
    const base = provider.config.publicBaseUrl ? String(provider.config.publicBaseUrl).replace(/\/+$/, '') : '';
    refs.video = { path: projectPath(project.id, shot.clip), url: base ? `${base}/files/${project.id}/${shot.clip}` : null };
  }
  for (const id of shot.castIds || []) {
    const c = project.cast.find((x) => x.id === id);
    if (c?.image) refs.images.push({ path: projectPath(project.id, c.image), label: `${c.name || c.label}的样子`, kind: 'cast', id: c.id });
  }
  const sc = project.scenes.find((x) => x.id === shot.sceneId);
  if (sc?.image) refs.images.push({ path: projectPath(project.id, sc.image), label: `场景“${sc.name || sc.label}”`, kind: 'scene' });
  refs.images = refs.images.slice(0, caps.maxImageRefs);
  return refs;
}

export function promptFor(project, shot, refs) {
  return shot.promptOverride ?? composeVideoPrompt(project, shot, { video: !!refs.video, images: refs.firstFrame ? [] : refs.images, firstFrame: !!refs.firstFrame });
}

/**
 * 首帧模式：这个镜头的首帧怎么画（参考图 + 提示词），sig 用来判断已有的首帧还能不能复用。
 * 复刻时把原片这一帧当构图参考，再加人物定妆照、场景图。
 */
export function framePlan(project, shot) {
  const refs = [];
  if (project.mode === 'remake' && shot.keyframe) refs.push({ path: projectPath(project.id, shot.keyframe), label: '原片这个镜头的画面', kind: 'keyframe' });
  for (const id of shot.castIds || []) {
    const c = project.cast.find((x) => x.id === id);
    if (c?.image) refs.push({ path: projectPath(project.id, c.image), label: `${c.name || c.label}的样子`, kind: 'cast', id: c.id });
  }
  const sc = project.scenes.find((x) => x.id === shot.sceneId);
  if (sc?.image) refs.push({ path: projectPath(project.id, sc.image), label: `场景“${sc.name || sc.label}”`, kind: 'scene', id: sc.id });
  const prompt = composeFramePrompt(project, shot, refs);
  const sig = crypto.createHash('sha1').update(JSON.stringify([prompt, refs.map((r) => r.path), project.output.ratio])).digest('hex').slice(0, 16);
  return { refs, prompt, sig };
}

/** 已有的首帧还能用（描述和参考没变、文件还在） */
export function frameReusable(project, shot, plan) {
  if (!shot.frame?.file || !fs.existsSync(projectPath(project.id, shot.frame.file))) return false;
  // 用户自己上传的首帧：一直用它，直到用户换掉或删掉
  if (shot.frame.manual) return true;
  return shot.frame.sig === (plan || framePlan(project, shot)).sig;
}

/** 首帧的状态，给界面用：none 没画 / ready 可以直接用 / stale 描述或参考图改过了，出视频时会重画 */
export function frameState(project, shot) {
  if (!shot.frame?.file) return 'none';
  return frameReusable(project, shot) ? 'ready' : 'stale';
}

/**
 * 复刻时花钱前的提醒（不拦着，只提醒）：还没换掉的原片人物、原片里的品牌商标。
 */
export function remakeWarnings(p, shotIds) {
  if (p.mode !== 'remake' || !shotIds.length) return [];
  const out = [];
  const picked = p.shots.filter((s) => shotIds.includes(s.id));
  // 没换的人合成一句（人多的视频一人一条会刷屏，新手看着害怕）
  const kept = p.cast.filter((c) => !swappedItem(c) && picked.some((s) => s.castIds.includes(c.id)));
  if (kept.length) {
    const names = kept.slice(0, 4).map((c) => `「${c.label}」`).join('、') + (kept.length > 4 ? `等 ${kept.length} 人` : '');
    out.push(`${names}没写要换，会照原片的样子拍。原片人物有肖像权，正式发布前最好把主要人物换掉。`);
  }
  const nos = new Set(picked.map((s) => s.index + 1));
  const brands = (p.report?.brands || []).filter((b) => b.shots.some((n) => nos.has(n)));
  if (brands.length) out.push(`原片里有品牌或商标：${brands.map((b) => b.name).join('、')}。提示词已经要求不出现品牌标志，生成后再检查一下。`);
  return out;
}

/**
 * 定妆照、场景图能不能生成：要先写新的样子。复刻时还是原片的描述就不让生成（会画出原片的人和场景）。
 * 返回拦下的原因，能生成返回 null。
 */
export function imageBlocker(p, it, kind) {
  const what = kind === 'cast' ? `“${it.name || it.label}”的样子` : `场景“${it.name || it.label}”的样子`;
  const look = String(it.look || '').trim();
  if (!look) return `先写${what}，再生成`;
  if (p.mode === 'remake' && it.originalLook && look === String(it.originalLook).trim()) {
    return kind === 'cast' ? `“${it.label}”还是原片里的样子，先写要换成什么样的人，再生成定妆照` : `场景“${it.label}”还是原片的样子，先写要换成什么样，再生成场景图`;
  }
  return null;
}

function remoteTask(gen, reservations) {
  return gen?.taskId || reservations.find((r) => r.id === gen?.reservationId)?.taskId;
}

function guardResubmit(gen, label, forceResubmit, reservations = []) {
  if (['queued', 'submitting', 'running'].includes(gen?.status)) {
    throw new Error(`${label}正在生成或提交中，请勿重复提交`);
  }
  if (gen && !forceResubmit) {
    if (remoteTask(gen, reservations) && gen.submitState !== 'remote_failed') {
      throw new Error(`${label}已有提交给厂商的任务编号，请先点“接着查”查看结果；确认要另开新付费任务时再重新提交`);
    }
    if (['unknown', 'running_unknown', 'submitted'].includes(gen.submitState)) {
      throw new Error(`${label}上次提交结果未知，厂商侧可能已在扣费运行；请先在厂商控制台确认，如需另开付费任务请二次确认`);
    }
  }
}
const activeGen = (gen) => ['queued', 'submitting', 'running'].includes(gen?.status);
function crossModeConflict(p, kind, id, shotIds = []) {
  if (kind === 'part') {
    const hit = (p.shots || []).find((s) => shotIds.includes(s.id) && activeGen(s.gen));
    return hit ? `镜头 ${hit.index + 1} 正在按镜头生成，不能同时报价整条视频` : null;
  }
  const hit = (p.parts || []).find((part) => part.shotIds?.includes(id) && activeGen(part.gen));
  return hit ? '该镜头所在整条视频正在生成，不能同时按镜头报价' : null;
}

/** 报价：shots 是要生成的镜头，cast/scenes 是要生成定妆照/场景图的对象 */
export async function makeQuote(projectId, { shots = [], cast = [], scenes = [], frames = [], parts = [], forceResubmit = false }) {
  const pCheck = await getProject(projectId);
  if (pCheck.job && pCheck.job.type !== 'compose' && (pCheck.job.status === 'failed' || pCheck.job.status === 'running')) {
    throw new Error('拆解或写分镜尚未完成，请先重试完成后再生成');
  }
  // 一体化：要生成的段，先找出它们包含的镜头（改写描述、首帧都按镜头来）
  let partList = [];
  let v = null;
  let caps = null;
  if (shots.length || parts.length) {
    v = await resolveSlot('video');
    if (!v) throw new Error('“出视频”这一步还没选模型，去“模型设置”里选一个');
    caps = videoCaps(v.provider, v.model);
    if (quoteOverlap(pCheck, shots, parts, caps)) throw new Error('同一份报价不能同时包含镜头和包含该镜头的整段视频');
  }
  if (parts.length) {
    const p0 = await getProject(projectId);
    partList = partsOf(p0, caps).filter((x) => parts.includes(x.id));
    if (!partList.length) throw new Error('分段变了（可能换了视频模型），请重新点生成');
    await ensureAdapted(projectId, partList.flatMap((x) => x.shotIds));
  }
  const partFirst = partList.map((x) => x.shotIds[0]);
  // 只画首帧（先看首帧满不满意，再花钱出视频）；和出视频同一个镜头时以出视频为准
  frames = frames.filter((id) => !shots.includes(id) && !partFirst.includes(id));
  if (frames.length) await ensureAdapted(projectId, frames);
  // 换过人物/场景的镜头，先把描述改写好再报价，免得花钱拍出原片的人
  if (shots.length) await ensureAdapted(projectId, shots);
  const p = await getProject(projectId);
  const { reservations } = await readLedger();
  const s = await loadSettings();
  const items = [];
  let model = null;
  if (v) model = { provider: v.provider.name, model: v.model.label || v.model.id, caps, motion: p.mode === 'remake' && p.output.useOriginalMotion && caps.maxVideoRefs > 0 };
  for (const part of partList) {
    const conflict = crossModeConflict(p, 'part', part.id, part.shotIds);
    if (conflict) throw new Error(conflict);
    guardResubmit(part.gen, '这一段', forceResubmit, reservations);
    const first = p.shots.find((x) => x.id === part.shotIds[0]);
    if (first?.frameJob?.status === 'queued' || first?.frameJob?.status === 'running') throw new Error('开头的首帧正在画，画完再生成视频');
    const seconds = partSeconds(p, part, caps);
    // 原片当参考视频时，送进去的那段也可能按秒收费
    const sp = spanOf(p, part);
    const refSeconds = model.motion && p.source?.file ? Math.round(Math.min(sp.end - sp.start, caps.maxDuration) * 10) / 10 : 0;
    const q = await quoteOne(v.provider, v.model, { seconds, resolution: p.output.resolution, refSeconds });
    const nos = part.shotIds.map((id) => p.shots.find((x) => x.id === id)?.index + 1);
    const label = partList.length === 1 && part.shotIds.length === p.shots.length ? '整条视频' : `第 ${part.index + 1} 段（镜头 ${nos[0]}${nos.length > 1 ? `–${nos[nos.length - 1]}` : ''}）`;
    items.push({ kind: 'part', id: part.id, shotIds: part.shotIds, label, sub: `${part.shotIds.length} 个镜头一次生成${refSeconds && v.model.refPrice ? `，含原片参考 ${refSeconds} 秒` : ''}`, seconds, ...q, providerId: v.provider.id, modelId: v.model.id, fingerprint: itemFingerprint(p, { kind: 'part', id: part.id }, v.provider, v.model) });
    if (caps.refMode === 'firstFrame' && first && !frameReusable(p, first)) {
      const im = await resolveSlot('image');
      if (!im) throw new Error('这个视频模型要先画首帧，“出图”这一步还没选模型');
      const fq = await quoteOne(im.provider, im.model, { count: 1 });
      items.push({ kind: 'frame', id: first.id, label: `${label}的首帧图`, sub: '先画好第一帧，再让它动起来', ...fq, providerId: im.provider.id, modelId: im.model.id, fingerprint: itemFingerprint(p, { kind: 'frame', id: first.id }, im.provider, im.model) });
    }
  }
  if (shots.length) {
    model = { provider: v.provider.name, model: v.model.label || v.model.id, caps, motion: p.mode === 'remake' && p.output.useOriginalMotion && caps.maxVideoRefs > 0 };
    for (const id of shots) {
      const shot = p.shots.find((x) => x.id === id);
      if (!shot) continue;
      const conflict = crossModeConflict(p, 'shot', id);
      if (conflict) throw new Error(conflict);
      guardResubmit(shot.gen, `镜头 ${shot.index + 1}`, forceResubmit, reservations);
      if (shot.frameJob?.status === "queued" || shot.frameJob?.status === "running") throw new Error(`镜头 ${shot.index + 1} 的首帧正在画，画完再生成视频`);
      const seconds = genSeconds(shot, caps);
      const refSeconds = model.motion && shot.clip ? Math.min(Number(shot.duration) || 0, caps.maxDuration) : 0;
      const q = await quoteOne(v.provider, v.model, { seconds, resolution: p.output.resolution, refSeconds });
      items.push({ kind: 'shot', id, label: `镜头 ${shot.index + 1}`, sub: shot.purpose || '', seconds, ...q, providerId: v.provider.id, modelId: v.model.id, fingerprint: itemFingerprint(p, { kind: 'shot', id }, v.provider, v.model) });
      // 首帧模式：首帧图要先用出图模型画，单独报价；已有可复用的就不再花钱
      // 首帧照字段描述画，和手写的视频提示词无关：手写了提示词也要首帧
      if (caps.refMode === 'firstFrame' && !frameReusable(p, shot)) {
        const im = await resolveSlot('image');
        if (!im) throw new Error('这个视频模型要先画首帧，“出图”这一步还没选模型');
        const fq = await quoteOne(im.provider, im.model, { count: 1 });
        items.push({ kind: 'frame', id, label: `镜头 ${shot.index + 1} 首帧图`, sub: '先画好第一帧，再让它动起来', ...fq, providerId: im.provider.id, modelId: im.model.id, fingerprint: itemFingerprint(p, { kind: 'frame', id }, im.provider, im.model) });
      }
    }
  }
  if (frames.length) {
    const im = await resolveSlot('image');
    if (!im) throw new Error('“出图”这一步还没选模型，去“模型设置”里选一个');
    for (const id of frames) {
      const shot = p.shots.find((x) => x.id === id);
      if (!shot) continue;
      if (['queued', 'submitting', 'running'].includes(shot.gen?.status) || ['queued', 'running'].includes(shot.frameJob?.status)) continue;
      const fq = await quoteOne(im.provider, im.model, { count: 1 });
      items.push({ kind: 'frame', id, label: `镜头 ${shot.index + 1} 首帧图`, sub: shot.frame?.file ? '重画' : '先看首帧，满意再出视频', ...fq, providerId: im.provider.id, modelId: im.model.id, standalone: true, fingerprint: itemFingerprint(p, { kind: 'frame', id }, im.provider, im.model) });
    }
  }
  if (cast.length || scenes.length) {
    const im = await resolveSlot('image');
    if (!im) throw new Error('“出图”这一步还没选模型，去“模型设置”里选一个');
    await inspectProject(projectId, async (p) => {
      for (const [kind, ids] of [['cast', cast], ['scene', scenes]]) {
        for (const id of new Set(ids)) {
          const list = kind === 'cast' ? p.cast : p.scenes;
          const it = list.find((x) => x.id === id);
          if (!it) continue;
          if (['queued', 'running'].includes(it.imageJob?.status)) throw new Error('图片正在生成或排队中，请勿重复提交');
          const why = imageBlocker(p, it, kind);
          if (why) throw new Error(why);
          const q = await quoteOne(im.provider, im.model, { count: 1 });
          items.push({ kind, id, label: kind === 'cast' ? `${it.name || it.label} 定妆照` : `${it.name || it.label} 场景图`, ...q, providerId: im.provider.id, modelId: im.model.id, fingerprint: itemFingerprint(p, { kind, id }, im.provider, im.model) });
        }
      }
    });
  }
  if (!items.length) throw new Error('没有要生成的东西');
  const totals = {};
  for (const it of items) totals[it.unit] = Math.round(((totals[it.unit] || 0) + it.amount) * 100) / 100;
  const spent = await spentToday();
  const budget = { limit: s.budget.dailyLimit, unit: s.budget.unit, spent: Math.round(spent * 100) / 100 };
  const inBudgetUnit = totals[s.budget.unit] || 0;
  budget.over = budget.limit > 0 && spent + inBudgetUnit > budget.limit;
  const quoteId = newId('q_');
  quotes.set(quoteId, { projectId, items, forceResubmit, createdAt: Date.now() });
  const warnings = remakeWarnings(p, [...new Set([...shots, ...frames, ...partList.flatMap((x) => x.shotIds)])]);
  return { quoteId, items, totals, budget, model, warnings, unpriced: items.some((i) => i.unpriced) };
}

export async function confirmQuote(projectId, quoteId, { autoCompose = false } = {}) {
  if (confirmingQuotes.has(quoteId)) throw new Error('这份报价正在确认中，请勿重复提交');
  const q = quotes.get(quoteId);
  if (!q || q.projectId !== projectId) throw new Error('报价已失效，请重新点生成');
  if (Date.now() - q.createdAt > QUOTE_TTL) {
    quotes.delete(quoteId);
    throw new Error('报价超过 15 分钟已失效，请重新点生成');
  }
  confirmingQuotes.add(quoteId);
  try {
    const s = await loadSettings();
    const curVideo = await resolveSlot('video');
    const curImage = await resolveSlot('image');
    let accepted = [];
    if (quoteItemsOverlap(q.items)) throw new Error('同一份报价不能同时包含镜头和包含该镜头的整段视频');
    await updateProject(projectId, async (p) => {
      const { reservations } = await readLedger();
      const seen = new Set();
      const selected = q.items.filter((it) => {
        const key = `${it.kind}/${it.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        if (it.kind === 'cast' || it.kind === 'scene') {
          const x = (it.kind === 'cast' ? p.cast : p.scenes).find((x) => x.id === it.id);
          return x && !['queued', 'running'].includes(x.imageJob?.status);
        }
        if (it.kind === 'shot' || it.kind === 'part') {
          const x = (it.kind === 'shot' ? p.shots : p.parts || []).find((x) => x.id === it.id);
          const conflict = crossModeConflict(p, it.kind, it.id, it.shotIds);
          if (conflict) throw new Error(conflict);
          if (['queued', 'submitting', 'running'].includes(x?.gen?.status)) return false;
          if (it.kind === 'shot' && !x) return false;
          guardResubmit(x?.gen, it.kind === 'part' ? '这一段' : '这个镜头', q.forceResubmit, reservations);
          const first = p.shots.find((s) => s.id === (it.kind === 'shot' ? it.id : it.shotIds[0]));
          return !['queued', 'running'].includes(first?.frameJob?.status);
        }
        if (it.standalone) {
          const x = p.shots.find((x) => x.id === it.id);
          return x && !['queued', 'submitting', 'running'].includes(x.gen?.status) && !['queued', 'running'].includes(x.frameJob?.status);
        }
        return true;
      });
      // 视频未抢到槽位时，其附带的首帧也不预占；同批与部分重叠报价只保留唯一目标。
      const items = selected.filter((it) => it.kind !== 'frame' || it.standalone || selected.some((v) => (v.kind === 'shot' && v.id === it.id) || (v.kind === 'part' && v.shotIds[0] === it.id)));
      for (const it of items) {
        const isVideo = it.kind === 'shot' || it.kind === 'part';
        const slot = isVideo ? curVideo : curImage;
        if (!slot || slot.provider.id !== it.providerId || slot.model.id !== it.modelId) throw new Error(`${isVideo ? '出视频' : '出图'}的模型在报价后被换掉了，请重新报价`);
        if (it.fingerprint && itemFingerprint(p, it, slot.provider, slot.model) !== it.fingerprint) throw new Error('内容、参数或模型配置在报价后已变化，请重新报价');
      }
      // 覆盖失败 gen 前先处理明确未花的旧分项；未知费用独立留在账本继续约束上限。
      for (const it of items) {
        if (it.kind !== 'shot' && it.kind !== 'part') continue;
        const old = (it.kind === 'shot' ? p.shots : p.parts || []).find((x) => x.id === it.id)?.gen;
        if (old?.reservationId) {
          if (old.submitState === 'not_submitted' || old.submitState === 'remote_failed') await failReservation(old.reservationId);
          else await releaseReservation(old.reservationId, { onlyReserved: true });
        }
        if (old?.frame?.reservationId) await releaseReservation(old.frame.reservationId, { onlyReserved: true });
      }
      // 在同一个项目锁内重读、检查、预占并写入任务身份；并发确认不会产生重复预占。
      const ids = items.length ? await reserveBudget({ dailyLimit: s.budget.dailyLimit, unit: s.budget.unit, items, quoteId, projectId }) : [];
      accepted = items.map((it, idx) => ({ ...it, reservationId: ids[idx] }));
      const frames = new Map(accepted.filter((it) => it.kind === 'frame' && !it.standalone).map((it) => [it.id, it]));
      for (const it of accepted) {
        if (it.kind === 'cast' || it.kind === 'scene') {
          (it.kind === 'cast' ? p.cast : p.scenes).find((x) => x.id === it.id).imageJob = { status: 'queued', reservationId: it.reservationId };
        } else if (it.kind === 'frame' && it.standalone) {
          p.shots.find((x) => x.id === it.id).frameJob = { ...it, status: 'queued' };
        } else if (it.kind === 'shot' || it.kind === 'part') {
          let x;
          if (it.kind === 'shot') x = p.shots.find((x) => x.id === it.id);
          else {
            p.autoCompose = autoCompose;
            p.parts ||= [];
            x = p.parts.find((x) => x.id === it.id);
            if (!x) p.parts.push((x = { id: it.id, shotIds: it.shotIds, versions: [], selectedVersion: null, gen: null, promptOverride: null }));
          }
          const fr = frames.get(it.kind === 'shot' ? it.id : it.shotIds[0]);
          x.gen = {
            status: 'queued', providerId: it.providerId, modelId: it.modelId, seconds: it.seconds,
            cost: it.amount, unit: it.unit, reservationId: it.reservationId, fingerprint: it.fingerprint || null,
            frame: fr ? { providerId: fr.providerId, modelId: fr.modelId, cost: fr.amount, unit: fr.unit, reservationId: fr.reservationId, fingerprint: fr.fingerprint || null } : null,
            queuedAt: new Date().toISOString(),
          };
        }
      }
    });
    quotes.delete(quoteId);
    const videos = accepted.filter((it) => it.kind === 'shot' || it.kind === 'part');
    for (const it of videos) enqueue(projectId, it.id, it.kind);
    const soloFrames = accepted.filter((it) => it.kind === 'frame' && it.standalone);
    const imageItems = accepted.filter((it) => it.kind === 'cast' || it.kind === 'scene');
    for (const it of [...soloFrames, ...imageItems]) activePictures.add(it.reservationId);
    if (soloFrames.length) runFrames(projectId, soloFrames).finally(() => soloFrames.forEach((it) => activePictures.delete(it.reservationId)));
    if (imageItems.length) runImages(projectId, imageItems).finally(() => imageItems.forEach((it) => activePictures.delete(it.reservationId)));
    return { queued: videos.length, images: imageItems.length, frames: soloFrames.length };
  } finally {
    confirmingQuotes.delete(quoteId);
  }
}

// ---------- 视频队列 ----------
const queue = [];
let running = 0;
const inQueue = new Set();

function enqueue(projectId, id, kind = 'shot') {
  const key = `${projectId}/${id}`;
  if (inQueue.has(key)) return;
  inQueue.add(key);
  queue.push(kind === 'part' ? { projectId, partId: id } : { projectId, shotId: id });
  pump();
}

async function pump() {
  const s = await loadSettings();
  const limit = Math.max(1, Number(s.concurrency.video) || 2);
  while (running < limit && queue.length) {
    const job = queue.shift();
    running++;
    (job.partId ? runPart(job) : runShot(job))
      .catch(() => {})
      .finally(() => {
        running--;
        inQueue.delete(`${job.projectId}/${job.partId || job.shotId}`);
        pump();
      });
  }
}

async function setGen(projectId, shotId, patch) {
  return updateProject(projectId, (p) => {
    const shot = p.shots.find((x) => x.id === shotId);
    if (shot) shot.gen = { ...shot.gen, ...patch };
  });
}

/** 远端已接受后先存项目；项目不可写时，任务编号落在现有预占账本以供重启恢复。 */
async function persistSubmission(projectId, targetId, kind, gen, sub, prompt) {
  try {
    await updateProject(projectId, (p) => {
      const x = (kind === 'part' ? p.parts || [] : p.shots).find((x) => x.id === targetId);
      if (!x || x.gen?.reservationId !== gen.reservationId) throw new Error('已提交任务的项目占位已变化');
      x.gen = { ...x.gen, status: 'running', taskId: sub.taskId, submitState: 'submitted', prompt, message: null, startedAt: new Date().toISOString(), error: null };
      if (sub.canvasId) ((p.providerState ||= {})[gen.providerId] ||= {}).canvasId = sub.canvasId;
    });
  } catch (e) {
    await markReservation(gen.reservationId, 'submitted', { taskId: sub.taskId, submitState: 'running_unknown' });
    throw e;
  }
  await markReservation(gen.reservationId, 'submitted', { taskId: sub.taskId, submitState: 'submitted' });
}

async function persistVideoFailure(projectId, targetId, kind, gen, patch) {
  try {
    await (kind === 'part' ? setPartGen : setGen)(projectId, targetId, patch);
  } catch (e) {
    if (!patch.taskId) throw e;
    await markReservation(gen.reservationId, patch.submitState === 'remote_failed' ? 'unspent' : 'submitted', { taskId: patch.taskId, submitState: patch.submitState });
  }
}

async function runShot({ projectId, shotId }) {
  let p;
  try {
    p = await getProject(projectId);
  } catch {
    return;
  }
  const shot = p.shots.find((x) => x.id === shotId);
  if (!shot) return;
  const gen = shot.gen || {};
  let submitStarted = !!gen.taskId;
  let frameStarted = !!gen.taskId;
  let taskId = gen.taskId;
  try {
    if (!taskId) {
      const v = await resolveExactModel(gen.providerId, gen.modelId);
      if (!v) throw new Error('报价锁定的出视频模型已不存在，请重新报价');
      if (gen.fingerprint && itemFingerprint(p, { kind: 'shot', id: shotId }, v.provider, v.model) !== gen.fingerprint) {
        throw new Error('镜头内容、参数或模型配置在排队后已变化，请重新报价');
      }
      const caps = videoCaps(v.provider, v.model);
      const refs = refsFor(p, shot, v.provider, caps);
      let images = refs.images.map((r) => r.path);
      let firstFrame;
      if (caps.refMode === 'firstFrame') {
        frameStarted = true;
        firstFrame = await ensureFrame(projectId, shotId, gen);
        refs.firstFrame = true;
        images = [firstFrame];
      }
      const prompt = promptFor(p, shot, refs);
      const state = p.providerState?.[v.provider.id] || {};
      await setGen(projectId, shotId, { status: 'submitting', message: '正在提交到厂商', submitStartedAt: new Date().toISOString() });
      const sub = await submitVideo(v.provider, v.model, {
        onSubmitting: async () => { await markReservation(gen.reservationId, 'submitting'); submitStarted = true; },
        onSpent: () => markReservation(gen.reservationId, 'spent'),
        prompt,
        images,
        firstFrame,
        videos: refs.video ? [refs.video] : [],
        duration: gen.seconds || genSeconds(shot, caps),
        ratio: p.output.ratio,
        resolution: p.output.resolution,
        canvasId: state.canvasId,
        label: `镜头 ${shot.index + 1}`,
        seed: shot.index,
      });
      taskId = sub.taskId;
      await persistSubmission(projectId, shotId, 'shot', gen, sub, prompt);
    } else {
      await setGen(projectId, shotId, { status: 'running', error: null });
    }

    const vid = newId('v_');
    const outFile = path.join(projectDir(projectId), 'shots', shotId, `${vid}.mp4`);
    {
      await waitVideo(gen.providerId, taskId, outFile, gen.reservationId);
      const thumb = await extractFrame(outFile, 0.5, outFile.replace(/\.mp4$/, '.jpg'), 480).catch(() => null);
      const cur = (await getProject(projectId)).shots.find((x) => x.id === shotId)?.gen || gen;
      await updateProject(projectId, (pp) => {
        const s = pp.shots.find((x) => x.id === shotId);
        const version = {
          id: vid,
          reservationId: gen.reservationId,
          file: relPath(projectId, outFile),
          thumb: thumb ? relPath(projectId, thumb) : null,
          createdAt: new Date().toISOString(),
          providerId: cur.providerId,
          modelId: cur.modelId,
          seconds: cur.seconds,
          cost: cur.cost,
          unit: cur.unit,
          prompt: cur.prompt,
        };
        s.versions.push(version);
        s.selectedVersion = vid;
        s.gen = { status: 'idle' };
      });
      await settleReservation(cur.reservationId, { projectId, shotId, kind: 'video', providerId: cur.providerId, modelId: cur.modelId, amount: cur.unit === (await loadSettings()).budget.unit ? cur.cost : 0, rawAmount: cur.cost, unit: cur.unit });
    }
  } catch (e) {
    let submitState = 'not_submitted';
    let msg = e.message;
    if (!submitStarted || e.notSubmitted) {
      if (gen.reservationId) await failReservation(gen.reservationId);
      if (gen.frame?.reservationId) await releaseReservation(gen.frame.reservationId, { onlyReserved: frameStarted });
    } else if (taskId) {
      if (e.remoteFailed) await failReservation(gen.reservationId);
      submitState = e.remoteFailed ? 'remote_failed' : 'running_unknown';
    } else {
      submitState = 'unknown';
      msg = `${e.message}（提交请求可能已发往厂商但未收到任务编号，结果未知，未自动重提；请先在厂商控制台确认）`;
    }
    await persistVideoFailure(projectId, shotId, 'shot', gen, { status: 'failed', ...(taskId ? { taskId } : {}), submitState, error: msg, message: null, failedAt: new Date().toISOString() });
    await reconcileReservations();
  }
}

/** 轮询到视频下载好；失败或超时抛错（任务编号保留，可以“接着查”） */
async function waitVideo(providerId, taskId, outFile, reservationId) {
  const deadline = Date.now() + 30 * 60 * 1000;
  const interval = providerId === 'mock' ? 1000 : 6000;
  let fails = 0;
  while (Date.now() < deadline) {
    await sleep(interval);
    let r;
    try {
      r = await pollVideo(providerId, { taskId, outFile, onSpent: () => markReservation(reservationId, 'spent') });
      fails = 0;
    } catch (e) {
      // 网络抖动：连续失败 5 次才算失败
      if (++fails >= 5) throw e;
      continue;
    }
    if (r.status === 'running') continue;
    if (r.status === 'failed') {
      const err = new Error(r.error || '生成失败');
      err.remoteFailed = r.remoteFailed === true;
      throw err;
    }
    await markReservation(reservationId, 'spent');
    return r;
  }
  throw new Error('等了 30 分钟还没生成好，可以点“接着查”继续等');
}

// ---------- 一体化：一段（几个镜头）一次生成 ----------
async function setPartGen(projectId, partId, patch) {
  return updateProject(projectId, (p) => {
    const part = (p.parts || []).find((x) => x.id === partId);
    if (part) part.gen = { ...part.gen, ...patch };
  });
}

async function runPart({ projectId, partId }) {
  let p;
  try {
    p = await getProject(projectId);
  } catch {
    return;
  }
  const part = (p.parts || []).find((x) => x.id === partId);
  if (!part) return;
  const gen = part.gen || {};
  let submitStarted = !!gen.taskId;
  let frameStarted = !!gen.taskId;
  let taskId = gen.taskId;
  try {
    if (!taskId) {
      const v = await resolveExactModel(gen.providerId, gen.modelId);
      if (!v) throw new Error('报价锁定的出视频模型已不存在，请重新报价');
      if (gen.fingerprint && itemFingerprint(p, { kind: 'part', id: partId }, v.provider, v.model) !== gen.fingerprint) {
        throw new Error('视频内容、参数或模型配置在排队后已变化，请重新报价');
      }
      const caps = videoCaps(v.provider, v.model);
      const shots = shotsOf(p, part);
      if (shots.length !== part.shotIds.length) throw new Error('这一段里有镜头被删掉了，请重新生成');
      const refs = partRefs(p, part, v.provider, caps);
      if (refs.video) {
        await setPartGen(projectId, partId, { status: 'running', message: '正在剪原片参考' });
        await extractClip(refs.video.clip.src, refs.video.clip.start, refs.video.clip.end, refs.video.path);
      }
      let images = refs.images.map((r) => r.path);
      let firstFrame;
      if (caps.refMode === 'firstFrame') {
        frameStarted = true;
        firstFrame = await ensureFrame(projectId, part.shotIds[0], gen, (patch) => setPartGen(projectId, partId, patch));
        refs.firstFrame = true;
        images = [firstFrame];
      }
      const prompt = partPrompt(p, part, refs, caps);
      const state = p.providerState?.[v.provider.id] || {};
      await setPartGen(projectId, partId, { status: 'submitting', message: '正在提交到厂商', submitStartedAt: new Date().toISOString() });
      const sub = await submitVideo(v.provider, v.model, {
        onSubmitting: async () => { await markReservation(gen.reservationId, 'submitting'); submitStarted = true; },
        onSpent: () => markReservation(gen.reservationId, 'spent'),
        prompt,
        images,
        firstFrame,
        videos: refs.video ? [{ path: refs.video.path, url: refs.video.url }] : [],
        duration: gen.seconds || partSeconds(p, part, caps),
        ratio: p.output.ratio,
        resolution: p.output.resolution,
        canvasId: state.canvasId,
        label: part.shotIds.length === p.shots.length ? '整条视频' : `第 ${(p.parts || []).indexOf(part) + 1} 段`,
        seed: 0,
      });
      taskId = sub.taskId;
      await persistSubmission(projectId, partId, 'part', gen, sub, prompt);
    } else {
      await setPartGen(projectId, partId, { status: 'running', error: null });
    }
    const vid = newId('v_');
    const outFile = path.join(projectDir(projectId), 'parts', partId, `${vid}.mp4`);
    await waitVideo(gen.providerId, taskId, outFile, gen.reservationId);
    const thumb = await extractFrame(outFile, 0.5, outFile.replace(/\.mp4$/, '.jpg'), 480).catch(() => null);
    const cur = ((await getProject(projectId)).parts || []).find((x) => x.id === partId)?.gen || gen;
    await updateProject(projectId, (pp) => {
      const x = pp.parts.find((y) => y.id === partId);
      x.versions.push({
        id: vid,
        reservationId: gen.reservationId,
        file: relPath(projectId, outFile),
        thumb: thumb ? relPath(projectId, thumb) : null,
        createdAt: new Date().toISOString(),
        providerId: cur.providerId,
        modelId: cur.modelId,
        seconds: cur.seconds,
        cost: cur.cost,
        unit: cur.unit,
        prompt: cur.prompt,
      });
      x.selectedVersion = vid;
      x.gen = { status: 'idle' };
    });
    await maybeCompose(projectId);
    await settleReservation(cur.reservationId, { projectId, partId, kind: 'video', providerId: cur.providerId, modelId: cur.modelId, amount: cur.unit === (await loadSettings()).budget.unit ? cur.cost : 0, rawAmount: cur.cost, unit: cur.unit });
  } catch (e) {
    let submitState = 'not_submitted';
    let msg = e.message;
    if (!submitStarted || e.notSubmitted) {
      if (gen.reservationId) await failReservation(gen.reservationId);
      if (gen.frame?.reservationId) await releaseReservation(gen.frame.reservationId, { onlyReserved: frameStarted });
    } else if (taskId) {
      if (e.remoteFailed) await failReservation(gen.reservationId);
      submitState = e.remoteFailed ? 'remote_failed' : 'running_unknown';
    } else {
      submitState = 'unknown';
      msg = `${e.message}（提交请求可能已发往厂商但未收到任务编号，结果未知，未自动重提；请先在厂商控制台确认）`;
    }
    await persistVideoFailure(projectId, partId, 'part', gen, { status: 'failed', ...(taskId ? { taskId } : {}), submitState, error: msg, message: null, failedAt: new Date().toISOString() });
    await reconcileReservations();
  }
}

/** 一键复刻：所有段都好了就自动合成（加字幕，不花钱） */
export async function maybeCompose(projectId) {
  const p = await getProject(projectId);
  if (!p.autoCompose || (p.parts || []).some((x) => ['queued', 'submitting', 'running'].includes(x.gen?.status))) return;
  if (p.job?.status === 'running') return;
  if (await missingText(p)) return;
  await updateProject(projectId, (pp) => {
    pp.autoCompose = false;
    pp.job = { type: 'compose', status: 'running', step: '合成', progress: 0, message: '正在合成成片' };
  });
  composeFinal(projectId, { subtitles: true, originalAudio: false });
}

export async function resumePart(projectId, partId) {
  const p = await getProject(projectId);
  const part = (p.parts || []).find((x) => x.id === partId);
  const taskId = remoteTask(part?.gen, (await readLedger()).reservations);
  if (!taskId) throw new Error('这一段没有可以接着查的任务');
  await setPartGen(projectId, partId, { status: 'queued', taskId, error: null });
  enqueue(projectId, partId, 'part');
}

/** 首帧模式：画（或复用）这个镜头的首帧，返回本地文件路径 */
async function ensureFrame(projectId, shotId, gen, status = (patch) => setGen(projectId, shotId, patch)) {
  const p = await getProject(projectId);
  const shot = p.shots.find((x) => x.id === shotId);
  const plan = framePlan(p, shot);
  if (frameReusable(p, shot, plan)) {
    if (gen.frame?.reservationId) await releaseReservation(gen.frame.reservationId, { onlyReserved: true });
    return projectPath(projectId, shot.frame.file);
  }
  if (!gen.frame) throw new Error('首帧需要重新画，但报价里没有这一项，请重新点生成');
  await status({ status: 'running', message: '正在画首帧' });
  const file = await drawFrame(projectId, shotId, gen.frame);
  await status({ message: '首帧画好了，正在提交视频' });
  return file;
}

/** 单独画首帧（不出视频） */
async function runFrames(projectId, items) {
  for (const it of items) {
    try {
      const claimed = await updateProject(projectId, (p) => {
        const s = p.shots.find((x) => x.id === it.id);
        if (s?.frameJob?.reservationId !== it.reservationId || s.frameJob.status !== 'queued') return false;
        s.frameJob = { ...s.frameJob, status: 'running' };
        return true;
      });
      if (!claimed) { await releaseReservation(it.reservationId, { onlyReserved: true }); continue; }
      await drawFrame(projectId, it.id, { providerId: it.providerId, modelId: it.modelId, cost: it.amount, unit: it.unit, reservationId: it.reservationId, fingerprint: it.fingerprint || null });
      await updateProject(projectId, (p) => {
        const s = p.shots.find((x) => x.id === it.id);
        if (s?.frameJob?.reservationId === it.reservationId) s.frameJob = null;
      });
    } catch (e) {
      await releaseReservation(it.reservationId, { onlyReserved: true });
      await reconcileReservations();
      await updateProject(projectId, (p) => {
        const s = p.shots.find((x) => x.id === it.id);
        if (s?.frameJob?.reservationId === it.reservationId) s.frameJob = { ...s.frameJob, status: 'failed', error: e.message };
      }).catch(() => {}); // 项目删除后账本仍保留已花/未知费用。
    }
  }
}

/** 照当前的描述和参考图画一张首帧，存到镜头上并记账；billing 是报价里这一项 */
async function drawFrame(projectId, shotId, billing) {
  const p = await getProject(projectId);
  const shot = p.shots.find((x) => x.id === shotId);
  if (!shot) {
    if (billing?.reservationId) await releaseReservation(billing.reservationId);
    throw new Error('镜头已被删除');
  }
  const im = await resolveExactModel(billing.providerId, billing.modelId);
  if (!im) {
    if (billing?.reservationId) await releaseReservation(billing.reservationId);
    throw new Error('报价锁定的出图模型已不存在，请重新报价');
  }
  if (billing.fingerprint && itemFingerprint(p, { kind: 'frame', id: shotId }, im.provider, im.model) !== billing.fingerprint) {
    if (billing?.reservationId) await releaseReservation(billing.reservationId);
    throw new Error('首帧内容、参数或模型配置在排队后已变化，请重新报价');
  }
  const plan = framePlan(p, shot);
  let files;
  try {
    ({ files } = await generateImage({
      prompt: plan.prompt,
      refs: plan.refs.map((r) => r.path),
      ratio: p.output.ratio,
      outDir: path.join(projectDir(projectId), 'shots', shotId),
      name: 'frame',
      label: `镜头 ${shot.index + 1} 首帧`,
      reservationId: billing.reservationId,
      providerId: billing.providerId,
      modelId: billing.modelId,
    }));
  } catch (e) {
    throw new Error(`首帧没画出来：${e.message}`);
  }
  await updateProject(projectId, (pp) => {
    const s = pp.shots.find((x) => x.id === shotId);
    if (s) s.frame = { reservationId: billing.reservationId, file: relPath(projectId, files[0]), sig: plan.sig, prompt: plan.prompt, createdAt: new Date().toISOString() };
  });
  const s = await loadSettings();
  const fr = billing;
  await settleReservation(fr.reservationId, { projectId, shotId, kind: 'frame', providerId: fr.providerId, modelId: fr.modelId, amount: fr.unit === s.budget.unit ? fr.cost : 0, rawAmount: fr.cost, unit: fr.unit });
  return files[0];
}

/** 失败了但任务编号还在：接着查，不重新提交（不会重复扣钱） */
export async function resumeShot(projectId, shotId) {
  const p = await getProject(projectId);
  const shot = p.shots.find((x) => x.id === shotId);
  const taskId = remoteTask(shot?.gen, (await readLedger()).reservations);
  if (!taskId) throw new Error('这个镜头没有可以接着查的任务');
  await setGen(projectId, shotId, { status: 'queued', taskId, error: null });
  enqueue(projectId, shotId);
}

/** 服务启动时：把没跑完的任务接回来；处于 submitting/无 taskId 的不自动重提，避免重复扣费 */
export async function resumeAll() {
  const { reservations } = await readLedger();
  const candidates = new Set(reservations.map((r) => r.id));
  const list = await listProjects();
  const active = new Set();
  const failed = [];
  const safelyReserved = new Set((await readLedger()).reservations.filter((r) => r.billingState === 'reserved').map((r) => r.id));
  for (const it of list) {
    await inspectProject(it.id, (p) => {
      for (const x of [...p.shots, ...(p.parts || [])]) {
        const g = x.gen;
        if (g?.status === 'failed' && ['not_submitted', 'remote_failed'].includes(g.submitState)) failed.push(g.reservationId);
        const interrupted = !inQueue.has(`${p.id}/${x.id}`) && !g?.taskId && !['unknown', 'running_unknown'].includes(g?.submitState) && ['running', 'submitting', 'failed'].includes(g?.status);
        if (g?.reservationId && !(safelyReserved.has(g.reservationId) && interrupted)) active.add(g.reservationId);
        if (g?.frame?.reservationId && !(safelyReserved.has(g.frame.reservationId) && interrupted)) active.add(g.frame.reservationId);
      }
      for (const j of [...p.cast, ...p.scenes].map((x) => x.imageJob).concat(p.shots.map((x) => x.frameJob))) {
        if (j?.reservationId && (activePictures.has(j.reservationId) || !safelyReserved.has(j.reservationId))) active.add(j.reservationId);
      }
    });
  }
  for (const id of failed) await failReservation(id);
  await reconcileReservations(active, candidates);
  for (const it of list) {
    const p = await getProject(it.id);
    // 先恢复项目写失败时留在账本的编号；停在可“接着查”的未知态，绝不重新提交。
    const recovered = [...p.shots, ...(p.parts || [])].filter((x) => !x.gen?.taskId && remoteTask(x.gen, reservations));
    if (recovered.length) {
      await updateProject(p.id, (pp) => {
        for (const x of [...pp.shots, ...(pp.parts || [])]) {
          if (x.gen?.taskId) continue;
          const taskId = remoteTask(x.gen, reservations);
          if (taskId) x.gen = { ...x.gen, status: 'failed', taskId, submitState: 'running_unknown', message: null, error: '厂商已接受任务，但本地保存中断，请点“接着查”恢复结果' };
        }
      }, { touch: false });
    }
    const unknownShots = [];
    const unknownParts = [];
    for (const s of p.shots) {
      if ((s.gen?.status === 'submitting' || s.gen?.status === 'running') && !s.gen?.taskId) {
        unknownShots.push(s.id);
      } else if (s.gen?.status === 'queued' || (s.gen?.status === 'running' && s.gen?.taskId)) {
        enqueue(p.id, s.id);
      }
    }
    for (const x of p.parts || []) {
      if ((x.gen?.status === 'submitting' || x.gen?.status === 'running') && !x.gen?.taskId) {
        unknownParts.push(x.id);
      } else if (x.gen?.status === 'queued' || (x.gen?.status === 'running' && x.gen?.taskId)) {
        enqueue(p.id, x.id, 'part');
      }
    }
    if (unknownShots.length || unknownParts.length) {
      const msg = '上次向厂商提交任务时服务中断，未收到任务编号，结果未知；为避免重复扣费未自动重提，请先到厂商控制台确认。';
      await updateProject(p.id, (pp) => {
        for (const sid of unknownShots) {
          const s = pp.shots.find((x) => x.id === sid);
          if (s?.gen) s.gen = { ...s.gen, status: 'failed', submitState: 'unknown', error: msg, message: null, failedAt: new Date().toISOString() };
        }
        for (const pid of unknownParts) {
          const x = (pp.parts || []).find((y) => y.id === pid);
          if (x?.gen) x.gen = { ...x.gen, status: 'failed', submitState: 'unknown', error: msg, message: null, failedAt: new Date().toISOString() };
        }
      }, { touch: false });
    }
    if (p.job?.status === 'running') {
      await updateProject(p.id, (pp) => {
        pp.job = { ...pp.job, status: 'failed', error: '上次处理被中断了，点“重试”再来一次', message: '上次处理被中断了' };
      }, { touch: false });
    }
    // 出图（定妆照、场景图、首帧）是一次请求，服务重启就断了：标成失败，让用户重新点
    const stuck = (j) => j && !activePictures.has(j.reservationId) && (j.status === 'running' || j.status === 'queued');
    if ([...p.cast, ...p.scenes].some((x) => stuck(x.imageJob)) || p.shots.some((s) => stuck(s.frameJob))) {
      await updateProject(p.id, (pp) => {
        const err = { status: 'failed', error: '上次出图被中断了，重新点一下' };
        for (const x of [...pp.cast, ...pp.scenes]) if (stuck(x.imageJob)) x.imageJob = { ...x.imageJob, ...err };
        for (const s of pp.shots) if (stuck(s.frameJob)) s.frameJob = { ...s.frameJob, ...err };
      }, { touch: false });
    }
  }
}

// ---------- 出图 ----------
async function runImages(projectId, items) {
  for (const it of items) {
    try {
      const p = await updateProject(projectId, (p) => {
        const x = (it.kind === 'cast' ? p.cast : p.scenes).find((y) => y.id === it.id);
        if (x?.imageJob?.reservationId !== it.reservationId) return { stale: true };
        if (x.imageJob.status !== 'queued') return { duplicate: true };
        x.imageJob = { ...x.imageJob, status: 'running' };
        return structuredClone(p);
      });
      if (p.stale) { await releaseReservation(it.reservationId, { onlyReserved: true }); continue; }
      if (p.duplicate) continue;
      const x = (it.kind === 'cast' ? p.cast : p.scenes).find((y) => y.id === it.id);
      const im = await resolveExactModel(it.providerId, it.modelId);
      if (!im) {
        await releaseReservation(it.reservationId);
        throw new Error('报价锁定的出图模型已不存在，请重新报价');
      }
      if (it.fingerprint && itemFingerprint(p, it, im.provider, im.model) !== it.fingerprint) {
        await releaseReservation(it.reservationId);
        throw new Error('出图内容、参数或模型配置在排队后已变化，请重新报价');
      }
      const prompt = composeImagePrompt(p, x, it.kind);
      const state = { ...(p.providerState?.[it.providerId] || {}) };
      const refs = x.image ? [projectPath(projectId, x.image)] : [];
      const { files } = await generateImage({
        prompt,
        refs,
        ratio: it.kind === 'cast' ? '3:4' : p.output.ratio === '9:16' ? '16:9' : p.output.ratio,
        outDir: path.join(projectDir(projectId), 'refs'),
        name: `${it.kind}-${it.id}`,
        label: x.name || x.label,
        state,
        reservationId: it.reservationId,
        providerId: it.providerId,
        modelId: it.modelId,
      });
      await updateProject(projectId, (pp) => {
        const l = it.kind === 'cast' ? pp.cast : pp.scenes;
        const y = l.find((z) => z.id === it.id);
        if (y?.imageJob?.reservationId === it.reservationId) {
          y.image = relPath(projectId, files[0]);
          y.imageJob = null;
        }
        if (state.canvasId) ((pp.providerState ||= {})[it.providerId] ||= {}).canvasId = state.canvasId;
      });
      const s = await loadSettings();
      await settleReservation(it.reservationId, { projectId, kind: 'image', providerId: it.providerId, modelId: it.modelId, amount: it.unit === s.budget.unit ? it.amount : 0, rawAmount: it.amount, unit: it.unit });
    } catch (e) {
      await releaseReservation(it.reservationId, { onlyReserved: true });
      await reconcileReservations();
      await updateProject(projectId, (pp) => {
        const l = it.kind === 'cast' ? pp.cast : pp.scenes;
        const y = l.find((z) => z.id === it.id);
        if (y?.imageJob?.reservationId === it.reservationId) y.imageJob = { ...y.imageJob, status: 'failed', error: e.message };
      }).catch(() => {}); // 项目已删除时只保留账本结算。
    }
  }
}

export { PROJECTS_DIR };
