// 一体化生成：短视频不用一个镜头一个镜头地生成，把几个镜头写进一段提示词，一次出整条。
// 原片超过视频模型最长时长时，按镜头顺序分成几段，每段一次生成，合成时接起来。
// 段（part）存在 project.parts 里：{ id, shotIds, versions, selectedVersion, gen, promptOverride }。
// 段的 id 由它包含的镜头算出来，换了模型、分组变了，旧段的版本还留着，接得上就照样用。
import crypto from 'node:crypto';
import { composeWholePrompt } from '../prompts.mjs';
import { normalizeDuration } from '../providers/index.mjs';
import { projectPath } from '../store.mjs';

export const durOf = (s) => Number(s.duration) || Math.max(0, (s.end || 0) - (s.start || 0)) || 3;
export const genModeOf = (p) => (p.output?.genMode === 'shots' ? 'shots' : 'whole');

/**
 * 按顺序把镜头分组：组数最少，各组尽量一样长。
 * 每组允许比 max 长一点（10%，至少 0.5 秒）：生成时夹到 max，动作稍快一点，比多切一段自然。
 */
export function planGroups(shots, max = 15) {
  if (!shots.length) return [];
  const total = shots.reduce((n, s) => n + durOf(s), 0);
  const slack = Math.max(0.5, max * 0.1);
  const n = Math.max(1, Math.ceil((total - slack) / max));
  const target = total / n;
  const groups = [];
  let cur = [];
  let sum = 0;
  for (const s of shots) {
    const d = durOf(s);
    const tooLong = sum + d > max + slack;
    const pastTarget = groups.length < n - 1 && sum + d / 2 > target;
    if (cur.length && (tooLong || pastTarget)) {
      groups.push(cur);
      cur = [];
      sum = 0;
    }
    cur.push(s.id);
    sum += d;
  }
  if (cur.length) groups.push(cur);
  return groups;
}

export const partIdOf = (shotIds) => `pt_${crypto.createHash('sha1').update(shotIds.join(',')).digest('hex').slice(0, 10)}`;

/** 现在该有哪些段（按当前视频模型的最长时长分组）；已经存过的段沿用它的版本和状态 */
/**
 * 一次生成里能不能切镜头：从首帧开始动的模型（Wan2.2、可灵、万相图生视频等）只能拍一个连续镜头，
 * 把两个镜头塞进一段，第二个镜头会被吞掉。这类模型每个镜头单独一段，各画各的首帧。
 */
export const canCut = (caps) => !!caps && caps.refMode !== 'firstFrame';

export function partsOf(p, caps) {
  const groups = canCut(caps) ? planGroups(p.shots, caps?.maxDuration || 15) : p.shots.map((s) => [s.id]);
  return groups.map((ids, index) => {
    const id = partIdOf(ids);
    const old = (p.parts || []).find((x) => x.id === id);
    return { id, shotIds: ids, versions: [], selectedVersion: null, gen: null, promptOverride: null, ...old, index };
  });
}

export const shotsOf = (p, part) => part.shotIds.map((id) => p.shots.find((s) => s.id === id)).filter(Boolean);

/** 段在原片里的起止时间 */
export function spanOf(p, part) {
  const ss = shotsOf(p, part);
  if (!ss.length) return { start: 0, end: 0, duration: 0 };
  const start = Number(ss[0].start) || 0;
  const duration = ss.reduce((n, s) => n + durOf(s), 0);
  return { start, end: start + duration, duration };
}

/** 这一段要生成几秒：原片时长取整，再按模型实际档位归一化 */
export function partSeconds(p, part, caps) {
  const want = Math.round(spanOf(p, part).duration) || caps.minDuration;
  return normalizeDuration(want, caps);
}

export function pickVersion(x) {
  return x.versions?.find((v) => v.id === x.selectedVersion) || x.versions?.[x.versions.length - 1] || null;
}

export function partStatus(part) {
  if (part.gen?.status === 'queued' || part.gen?.status === 'submitting' || part.gen?.status === 'running') return 'running';
  if (part.gen?.status === 'failed') return 'failed';
  return part.versions?.length ? 'done' : 'idle';
}

/**
 * 这一段会带哪些参考：原片这一段当参考视频（模型支持、开关打开时），出场人物的定妆照、场景图。
 * 参考视频要在提交前剪出来（clipRel），不超过模型最长时长。
 */
export function partRefs(p, part, provider, caps) {
  const ss = shotsOf(p, part);
  const refs = { video: null, images: [] };
  if (p.mode === 'remake' && p.output.useOriginalMotion && caps.maxVideoRefs > 0 && p.source?.file) {
    const { start, end } = spanOf(p, part);
    const rel = `parts/${part.id}/ref.mp4`;
    const base = provider.config.publicBaseUrl ? String(provider.config.publicBaseUrl).replace(/\/+$/, '') : '';
    refs.video = { path: projectPath(p.id, rel), url: base ? `${base}/files/${p.id}/${rel}` : null, clip: { src: projectPath(p.id, p.source.file), start, end: Math.min(end, start + caps.maxDuration) } };
  }
  const castIds = [...new Set(ss.flatMap((s) => s.castIds || []))];
  for (const id of castIds) {
    const c = p.cast.find((x) => x.id === id);
    if (c?.image) refs.images.push({ path: projectPath(p.id, c.image), label: `${c.name || c.label}的样子`, kind: 'cast', id: c.id });
  }
  for (const id of [...new Set(ss.map((s) => s.sceneId).filter(Boolean))]) {
    const sc = p.scenes.find((x) => x.id === id);
    if (sc?.image) refs.images.push({ path: projectPath(p.id, sc.image), label: `场景“${sc.name || sc.label}”`, kind: 'scene' });
  }
  refs.images = refs.images.slice(0, caps.maxImageRefs);
  return refs;
}

export function partPrompt(p, part, refs, caps) {
  if (part.promptOverride) return part.promptOverride;
  return composeWholePrompt(p, shotsOf(p, part), { video: !!refs.video, images: refs.firstFrame ? [] : refs.images, firstFrame: !!refs.firstFrame }, caps ? partSeconds(p, part, caps) : undefined);
}

/**
 * 合成用哪些段：先用当前分组里生成好的；没生成的，看以前（换模型前）生成的段能不能从这个镜头接上。
 * 返回 { parts, missing }，missing 是还没生成的段号（从 1 开始）。
 */
export function pickParts(p, caps) {
  const planned = partsOf(p, caps);
  const extra = (p.parts || []).filter((x) => !planned.some((y) => y.id === x.id));
  const all = [...planned, ...extra];
  const parts = [];
  const missing = [];
  let i = 0;
  while (i < p.shots.length) {
    const fits = (x) => pickVersion(x) && x.shotIds.length && x.shotIds.every((id, k) => p.shots[i + k]?.id === id);
    const got = all.find(fits);
    if (got) {
      parts.push(got);
      i += got.shotIds.length;
      continue;
    }
    const pl = planned.find((x) => x.shotIds.includes(p.shots[i].id));
    missing.push(pl.index + 1);
    i = p.shots.findIndex((s) => s.id === pl.shotIds[pl.shotIds.length - 1]) + 1;
  }
  return { parts, missing };
}
