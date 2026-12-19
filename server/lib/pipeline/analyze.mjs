// 复刻：上传的视频 → 切镜头 → 抽帧 → 听台词 → 逐镜头看懂画面 → 总结爆点、合并人物和场景
import fs from 'node:fs';
import path from 'node:path';
import { loadSettings } from '../settings.mjs';
import { chatWith, transcribe } from '../providers/index.mjs';
import { REPORT_SYSTEM, SHOT_ANALYSIS_SYSTEM, reportUser, shotAnalysisUser } from '../prompts.mjs';
import { detectCuts, extractAudio, extractClip, extractFrame, makeStrip, nearestRatio, planShots, probe } from '../ffmpeg.mjs';
import { getProject, projectDir, projectPath, relPath, setJob, updateProject } from '../store.mjs';
import { mapLimit, newId } from '../util.mjs';

const hasFile = (projectId, rel) => {
  if (!rel) return false;
  try {
    return fs.existsSync(projectPath(projectId, rel));
  } catch {
    return false;
  }
};

export async function analyzeRemake(projectId) {
  const dir = projectDir(projectId);
  const settings = await loadSettings();
  const step = (stepName, progress, message) => setJob(projectId, { type: 'analyze', status: 'running', step: stepName, progress, message, error: null });
  try {
    let p = await getProject(projectId);
    const src = projectPath(projectId, p.source.file);

    await step('读视频', 0.02, '正在读取视频信息');
    const info = await probe(src);
    if (info.duration > 600) throw new Error('视频超过 10 分钟，建议先剪短再复刻');

    // 已有镜头时（中后段失败重试）保留原镜头 ID、人工编辑、人物场景与已生成版本
    if (!p.shots.length) {
      await step('切镜头', 0.06, '正在找镜头切换点');
      const cuts = await detectCuts(src, settings.defaults.sceneThreshold || 0.3);
      const segs = planShots(cuts, info.duration, { minLen: 1.0, maxLen: 10 });

      await updateProject(projectId, (pp) => {
        pp.source = { ...pp.source, ...info, ratio: nearestRatio(info.width, info.height) };
        pp.output.ratio = pp.source.ratio;
        pp.shots = segs.map((s, i) => newShot(i, s.start, s.end));
        pp.cast = [];
        pp.scenes = [];
        pp.report = null;
      });
    } else if (!p.source?.duration) {
      await updateProject(projectId, (pp) => {
        pp.source = { ...pp.source, ...info, ratio: pp.source.ratio || nearestRatio(info.width, info.height) };
      });
    }

    p = await getProject(projectId);
    const needFrames = p.shots.filter((s) => !hasFile(projectId, s.clip) || !hasFile(projectId, s.keyframe) || !hasFile(projectId, s.strip));
    if (needFrames.length) {
      await step('抽帧', 0.12, `正在为 ${needFrames.length} 个镜头截图`);
      await mapLimit(needFrames, 3, async (shot) => {
        const len = shot.end - shot.start;
        const base = path.join(dir, 'shots', shot.id);
        const clip = hasFile(projectId, shot.clip) ? projectPath(projectId, shot.clip) : await extractClip(src, shot.start, shot.end, `${base}/clip.mp4`);
        const times = [shot.start + len * 0.12, shot.start + len * 0.5, shot.start + len * 0.88];
        const frames = [];
        for (let k = 0; k < 3; k++) frames.push(await extractFrame(src, times[k], `${base}/f${k}.jpg`, 360));
        const keyframe = hasFile(projectId, shot.keyframe) ? projectPath(projectId, shot.keyframe) : await extractFrame(src, times[1], `${base}/key.jpg`, 720);
        const strip = await makeStrip(frames, `${base}/strip.jpg`);
        await updateProject(projectId, (pp) => {
          const s = pp.shots.find((x) => x.id === shot.id);
          if (!s) return;
          s.clip = relPath(projectId, clip);
          s.keyframe = relPath(projectId, keyframe);
          s.strip = relPath(projectId, strip);
        });
      });
    }
    await updateProject(projectId, (pp) => {
      if (!pp.cover) pp.cover = pp.shots[0]?.keyframe || null;
    });

    // dialogueChecked：确实知道原片有没有台词（没声音，或者“听台词”真的听过）。已听过则重试时复用
    p = await getProject(projectId);
    if (!p.dialogueChecked) {
      if (!info.hasAudio) {
        await updateProject(projectId, (pp) => {
          pp.dialogueChecked = true;
        });
      } else {
        await step('听台词', 0.2, '正在把台词转成文字');
        try {
          const audio = await extractAudio(src, path.join(dir, 'audio.mp3'));
          const segsA = await transcribe(audio);
          if (segsA) {
            await updateProject(projectId, (pp) => {
              pp.dialogueChecked = true;
            });
          }
          if (segsA?.length) {
            await updateProject(projectId, (pp) => {
              for (const s of pp.shots) {
                const lines = segsA.filter((a) => overlap(a.start, a.end, s.start, s.end) > 0.5 * Math.min(a.end - a.start, s.end - s.start) || (a.start >= s.start && a.start < s.end));
                s.transcript = lines.map((a) => a.text).join(' ').trim();
                if (!s.dialogue) s.dialogue = s.transcript;
              }
            });
          }
        } catch (e) {
          await updateProject(projectId, (pp) => {
            pp.warnings = [...(pp.warnings || []), `台词没听出来：${e.message}`];
          });
        }
      }
    }

    p = await getProject(projectId);
    const total = p.shots.length;
    const pendingVision = p.shots.filter((s) => !s.analysis || s.analysis.error);
    let done = total - pendingVision.length;
    if (pendingVision.length) {
      await step('看懂画面', 0.25 + 0.6 * (done / Math.max(1, total)), `正在看第 ${done + 1} / ${total} 个镜头`);
      await mapLimit(pendingVision, Math.max(1, settings.concurrency.vision || 3), async (shot) => {
        let a;
        try {
          a = await chatWith('vision', {
            json: true,
            purpose: 'shot',
            mockData: { index: shot.index },
            messages: [
              { role: 'system', content: SHOT_ANALYSIS_SYSTEM },
              {
                role: 'user',
                content: [
                  { type: 'image', file: projectPath(projectId, shot.strip) },
                  { type: 'text', text: shotAnalysisUser(shot, total) },
                ],
              },
            ],
          });
        } catch (e) {
          a = { error: e.message };
        }
        done++;
        await updateProject(projectId, (pp) => {
          const s = pp.shots.find((x) => x.id === shot.id);
          if (!s) return;
          s.analysis = a;
          if (!a.error) {
            for (const k of ['shotSize', 'camera', 'action', 'emotion', 'lighting', 'onScreenText', 'purpose']) {
              if (!s[k]) s[k] = String(a[k] || '');
            }
          }
          pp.job = { ...pp.job, progress: 0.25 + 0.6 * (done / total), message: `已看完 ${done} / ${total} 个镜头` };
        });
      });
    }

    p = await getProject(projectId);
    const failed = p.shots.filter((s) => s.analysis?.error);
    if (failed.length === p.shots.length) throw new Error(`看懂画面这一步全部失败：${failed[0].analysis.error}`);

    if (!p.report) {
      await step('总结爆点', 0.88, '正在分析为什么火、合并人物和场景');
      const r = await chatWith('chat', {
        json: true,
        purpose: 'report',
        mockData: { shots: p.shots },
        messages: [
          { role: 'system', content: REPORT_SYSTEM },
          { role: 'user', content: reportUser(p) },
        ],
      });
      await updateProject(projectId, (pp) => applyReport(pp, r));
    }

    await setJob(projectId, { type: 'analyze', status: 'done', step: '完成', progress: 1, message: failed.length ? `拆解完成，有 ${failed.length} 个镜头没看懂，可以手动补` : '拆解完成' });
  } catch (e) {
    await setJob(projectId, { type: 'analyze', status: 'failed', error: e.message, message: e.message });
  }
}

const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

export function newShot(index, start, end, extra = {}) {
  return {
    id: newId('s_'),
    index,
    start,
    end,
    duration: Math.round((end - start) * 10) / 10,
    clip: null,
    keyframe: null,
    strip: null,
    transcript: '',
    analysis: null,
    shotSize: '',
    camera: '',
    action: '',
    emotion: '',
    lighting: '',
    onScreenText: '',
    purpose: '',
    dialogue: '',
    sceneId: null,
    castIds: [],
    promptOverride: null,
    versions: [],
    selectedVersion: null,
    gen: { status: 'idle' },
    ...extra,
  };
}

/** 各镜头里认出的品牌、商标，合并去重：[{ name, shots: [镜头序号] }] */
export function brandsOf(shots) {
  const map = new Map();
  for (const s of shots) {
    for (const b of Array.isArray(s.analysis?.brands) ? s.analysis.brands : []) {
      const name = String(b || '').trim().slice(0, 40);
      if (!name || /^(无|没有|none|null)$/i.test(name)) continue;
      const key = name.toLowerCase();
      if (!map.has(key)) map.set(key, { name, shots: [] });
      const it = map.get(key);
      if (!it.shots.includes(s.index + 1)) it.shots.push(s.index + 1);
    }
  }
  return [...map.values()];
}

/** 把模型给的报告写进项目：爆点、人物表、场景表，并把人物/场景挂到镜头上 */
function applyReport(p, r) {
  p.report = {
    summary: String(r.summary || ''),
    hook: String(r.hook || ''),
    structure: arr(r.structure),
    whyViral: arr(r.whyViral),
    remakeTips: arr(r.remakeTips),
  };
  p.report.brands = brandsOf(p.shots);
  if (r.title && (p.title === '未命名复刻' || !p.title)) p.title = String(r.title).slice(0, 30);
  if (!p.cast?.length) {
    const castKey = new Map();
    p.cast = (Array.isArray(r.cast) ? r.cast : []).map((c) => {
      const id = newId('c_');
      castKey.set(String(c.key), id);
      const firstShot = p.shots[(Array.isArray(c.shots) ? c.shots[0] : 1) - 1];
      return { id, label: String(c.label || '人物'), originalLook: String(c.look || ''), name: '', look: String(c.look || ''), image: null, originalImage: firstShot?.keyframe || null };
    });
    for (const c of Array.isArray(r.cast) ? r.cast : []) {
      for (const n of Array.isArray(c.shots) ? c.shots : []) {
        const s = p.shots[n - 1];
        const id = castKey.get(String(c.key));
        if (s && id && !s.castIds.includes(id)) s.castIds.push(id);
      }
    }
  }
  if (!p.scenes?.length) {
    const sceneKey = new Map();
    p.scenes = (Array.isArray(r.scenes) ? r.scenes : []).map((s) => {
      const id = newId('sc_');
      sceneKey.set(String(s.key), id);
      const firstShot = p.shots[(Array.isArray(s.shots) ? s.shots[0] : 1) - 1];
      return { id, label: String(s.label || '场景'), originalLook: String(s.look || ''), name: '', look: String(s.look || ''), image: null, originalImage: firstShot?.keyframe || null };
    });
    for (const sc of Array.isArray(r.scenes) ? r.scenes : []) {
      for (const n of Array.isArray(sc.shots) ? sc.shots : []) {
        const s = p.shots[n - 1];
        if (s && !s.sceneId) s.sceneId = sceneKey.get(String(sc.key)) || null;
      }
    }
  }
}

const arr = (v) => (Array.isArray(v) ? v.map(String) : v ? [String(v)] : []);
