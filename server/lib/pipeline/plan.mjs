// 原创：一句话或剧本 → 分镜、人物表、场景表
import { resolveSlot } from '../settings.mjs';
import { chatWith, videoCaps } from '../providers/index.mjs';
import { originalSystem, originalUser } from '../prompts.mjs';
import { getProject, setJob, updateProject } from '../store.mjs';
import { newId } from '../util.mjs';
import { newShot } from './analyze.mjs';

export async function planOriginal(projectId) {
  try {
    await setJob(projectId, { type: 'plan', status: 'running', step: '写分镜', progress: 0.1, message: '正在写分镜', error: null });
    const p = await getProject(projectId);
    const video = await resolveSlot('video');
    const caps = video ? videoCaps(video.provider, video.model) : { minDuration: 4, maxDuration: 10 };
    const minDur = Math.max(2, caps.minDuration);
    const maxDur = Math.max(minDur, Math.min(caps.maxDuration, 10));
    const r = await chatWith('chat', {
      json: true,
      purpose: 'original',
      mockData: { idea: p.idea, targetSeconds: p.output.targetSeconds, minDur, maxDur },
      maxTokens: 6000,
      messages: [
        { role: 'system', content: originalSystem({ minDur, maxDur }) },
        { role: 'user', content: originalUser(p) },
      ],
    });
    if (!Array.isArray(r.shots) || !r.shots.length) throw new Error('模型没有写出分镜，换个说法再试一次');
    await updateProject(projectId, (pp) => {
      const castKey = new Map();
      pp.cast = (r.cast || []).map((c) => {
        const id = newId('c_');
        castKey.set(String(c.key), id);
        return { id, label: String(c.label || '人物'), originalLook: '', name: String(c.label || ''), look: String(c.look || ''), base: { name: String(c.label || '人物'), look: String(c.look || '') }, image: null, originalImage: null };
      });
      const sceneKey = new Map();
      pp.scenes = (r.scenes || []).map((s) => {
        const id = newId('sc_');
        sceneKey.set(String(s.key), id);
        return { id, label: String(s.label || '场景'), originalLook: '', name: String(s.label || ''), look: String(s.look || ''), base: { name: String(s.label || '场景'), look: String(s.look || '') }, image: null, originalImage: null };
      });
      let t = 0;
      pp.shots = r.shots.map((s, i) => {
        const d = Math.min(maxDur, Math.max(minDur, Number(s.duration) || minDur));
        const shot = newShot(i, t, t + d, {
          duration: d,
          shotSize: String(s.shotSize || ''),
          camera: String(s.camera || ''),
          action: String(s.action || ''),
          emotion: String(s.emotion || ''),
          lighting: String(s.lighting || ''),
          dialogue: String(s.dialogue || ''),
          onScreenText: String(s.onScreenText || ''),
          sceneId: sceneKey.get(String(s.scene)) || null,
          castIds: (Array.isArray(s.cast) ? s.cast : []).map((k) => castKey.get(String(k))).filter(Boolean),
        });
        t += d;
        return shot;
      });
      if (r.title && (!pp.title || pp.title === '未命名原创')) {
        const ideaTitle = String(pp.idea || '').split(/[。！？!?\n]/)[0].trim();
        pp.title = (ideaTitle || String(r.title)).slice(0, 120);
      }
      pp.report = { summary: String(r.summary || ''), hook: String(r.hook || ''), structure: [], whyViral: [], remakeTips: [] };
    });
    await setJob(projectId, { type: 'plan', status: 'done', step: '完成', progress: 1, message: '分镜写好了' });
  } catch (e) {
    await setJob(projectId, { type: 'plan', status: 'failed', error: e.message, message: e.message });
  }
}
