// 合成成片：统一尺寸，可选烧录字幕。
// 一体化（默认）：按顺序接上每一段（短视频通常就一段）；按镜头生成：取每个镜头选中的版本，裁到原镜头时长。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { compose, frameSize, probe } from '../ffmpeg.mjs';
import { videoCaps } from '../providers/index.mjs';
import { resolveSlot } from '../settings.mjs';
import { getProject, projectDir, projectPath, relPath, setJob, updateProject } from '../store.mjs';
import { srtTime } from '../util.mjs';
import { stripSpeakers } from '../prompts.mjs';
import { durOf, genModeOf, partsOf, pickParts, pickVersion } from './whole.mjs';

export function missingShots(p) {
  return p.shots.filter((s) => !pickVersion(s)).map((s) => s.index + 1);
}

async function currentCaps() {
  const v = await resolveSlot('video');
  return v ? videoCaps(v.provider, v.model) : null;
}

/** 合成前还缺什么，给界面和接口用；空字符串表示齐了 */
export async function missingText(p, caps) {
  if (!p.shots.length) return '还没有镜头';
  if (genModeOf(p) === 'shots') {
    const m = missingShots(p);
    return m.length ? `还有镜头没生成：${m.join('、')}` : '';
  }
  const c = caps === undefined ? await currentCaps() : caps;
  const { missing } = pickParts(p, c);
  if (!missing.length) return '';
  return partsOf(p, c).length === 1 ? '整条视频还没生成' : `还有第 ${missing.join('、')} 段没生成`;
}

/** 要接起来的片段：[{ file, duration, sourceStart, sourceEnd, hasAudio, shots: [{ shot, offset, length }] }] */
async function pieces(p) {
  if (genModeOf(p) === 'shots') {
    const out = [];
    for (const s of p.shots) {
      const file = projectPath(p.id, pickVersion(s).file);
      const want = durOf(s);
      const info = await probe(file);
      const real = info.duration || want;
      const d = Math.min(want, real);
      const sourceStart = Number(s.start) || 0;
      out.push({ file, duration: want, sourceStart, sourceEnd: Number(s.end) || sourceStart + want, hasAudio: info.hasAudio, shots: [{ shot: s, offset: 0, length: d }] });
    }
    return out;
  }
  const { parts } = pickParts(p, await currentCaps());
  const out = [];
  for (const part of parts) {
    const file = projectPath(p.id, pickVersion(part).file);
    const info = await probe(file);
    const real = info.duration || 0;
    const ss = part.shotIds.map((id) => p.shots.find((s) => s.id === id)).filter(Boolean);
    const span = ss.reduce((n, s) => n + durOf(s), 0) || 1;
    // 生成出来的往往比原片长（模型按整秒出）：剪到原片这段的长度，节奏和原片一致；短了就按实际长度，台词时间按比例摊
    const d = real ? Math.min(real, span) : span;
    const k = d / span;
    let t = 0;
    const shots = ss.map((s) => {
      const it = { shot: s, offset: t * k, length: durOf(s) * k };
      t += durOf(s);
      return it;
    });
    const sourceStart = Number(ss[0]?.start) || 0;
    out.push({ file, duration: d, sourceStart, sourceEnd: sourceStart + span, hasAudio: info.hasAudio, shots });
  }
  return out;
}

/** 复刻时是否具备可选的原片音轨 */
export const canUseOriginalAudio = (p) => p.mode === 'remake' && !!p.source?.file && p.source.hasAudio !== false;

/** 复刻时是否改过台词（用于开启原片声音前拦截/提醒） */
export const hasDialogueChanged = (p) => p.mode === 'remake' && (p.shots || []).some((s) => String(s.dialogue || '').trim() !== String(s.transcript || '').trim());

export async function composeFinal(projectId, { subtitles = true, originalAudio = false, forceOriginalAudio = false } = {}) {
  try {
    const p = await getProject(projectId);
    const miss = await missingText(p);
    if (miss) throw new Error(miss);
    const useAudio = !!originalAudio && canUseOriginalAudio(p);
    if (useAudio && hasDialogueChanged(p) && !forceOriginalAudio) {
      throw new Error('你修改了台词，使用原片声音不会替换成新台词；如确认仍要使用原片声音，请明确确认后再合成');
    }
    await setJob(projectId, { type: 'compose', status: 'running', step: '合成', progress: 0.1, message: '正在合成成片', error: null });
    const { w, h } = frameSize(p.output.ratio, p.output.resolution);
    const list = await pieces(p);
    const items = list.map((x) => ({ file: x.file, duration: x.duration }));
    const dir = path.join(projectDir(projectId), 'final');
    await fsp.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    let srt = null;
    if (subtitles && p.shots.some((s) => s.dialogue?.trim())) {
      let t = 0;
      const lines = [];
      let n = 1;
      for (const piece of list) {
        const real = Math.min(piece.duration, (await probe(piece.file)).duration || piece.duration);
        for (const { shot, offset, length } of piece.shots) {
          if (!shot.dialogue?.trim()) continue;
          const a = t + Math.min(offset, real);
          const b = t + Math.min(offset + length, real);
          if (b - a < 0.3) continue;
          lines.push(`${n++}\n${srtTime(a + 0.1)} --> ${srtTime(b - 0.1)}\n${stripSpeakers(shot.dialogue)}\n`);
        }
        t += real;
      }
      srt = path.join(dir, `final-${stamp}.srt`);
      await fsp.writeFile(srt, lines.join('\n'), 'utf8');
    }
    const out = path.join(dir, `final-${stamp}.mp4`);
    const audio = useAudio
      ? { file: projectPath(projectId, p.source.file), segments: list.map((x) => ({ start: x.sourceStart, end: x.sourceEnd })) }
      : null;
    await compose({ items, out, w, h, srt, audio });
    const info = await probe(out);
    const generatedHasAudio = list.some((x) => x.hasAudio);
    const audioNote = useAudio
      ? '已按分段对齐使用原片声音（不会替换修改后的台词，配乐发布前请确认版权）'
      : generatedHasAudio
        ? '使用生成视频自带声音'
        : '生成的视频本身无声音，成片保持无声（未自动配音）';
    await updateProject(projectId, (pp) => {
      pp.final = {
        file: relPath(projectId, out),
        srt: srt ? relPath(projectId, srt) : null,
        duration: info.duration,
        createdAt: new Date().toISOString(),
        width: w,
        height: h,
        originalAudio: useAudio,
        generatedHasAudio,
        audioNote,
      };
    });
    await setJob(projectId, { type: 'compose', status: 'done', step: '完成', progress: 1, message: '成片合成好了' });
  } catch (e) {
    await setJob(projectId, { type: 'compose', status: 'failed', error: e.message, message: e.message });
  }
}
