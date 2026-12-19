// 模拟模型：不联网、不花钱，让整套流程在没有 Key 时也能演示。
// 返回内容都标了“模拟”，不会被误当成真实分析。
import path from 'node:path';
import { mockVideo, placeholderImage, frameSize } from '../ffmpeg.mjs';

const SIZES = ['近景', '中景', '特写', '全景', '中近景'];
const CAMERAS = ['固定镜头', '缓慢推近', '手持跟拍', '横移', '俯拍后拉'];
const EMOTIONS = ['好奇', '紧张', '惊讶', '释然', '期待'];
const PURPOSES = ['开头钩子', '交代背景', '制造冲突', '情绪高点', '反转', '结尾引导'];

function shotMock({ index }) {
  const i = index || 0;
  return {
    shotSize: SIZES[i % SIZES.length],
    camera: CAMERAS[i % CAMERAS.length],
    action: `模拟：人物在画面中做出动作，镜头 ${i + 1} 的内容需要接入看图模型才能真实识别`,
    emotion: EMOTIONS[i % EMOTIONS.length],
    setting: i % 3 === 2 ? '模拟：室外街道' : '模拟：室内房间',
    lighting: '模拟：自然光',
    people: [{ label: i % 4 === 3 ? '男生' : '女生', look: i % 4 === 3 ? '模拟：短发，深色外套' : '模拟：长发，浅色上衣' }],
    onScreenText: '',
    purpose: PURPOSES[Math.min(i, PURPOSES.length - 1)],
  };
}

function reportMock({ shots }) {
  const castMap = new Map();
  const sceneMap = new Map();
  shots.forEach((s, i) => {
    for (const p of s.analysis?.people || []) {
      if (!castMap.has(p.label)) castMap.set(p.label, { look: p.look, shots: [] });
      castMap.get(p.label).shots.push(i + 1);
    }
    const st = s.analysis?.setting || '场景';
    if (!sceneMap.has(st)) sceneMap.set(st, []);
    sceneMap.get(st).push(i + 1);
  });
  return {
    title: '模拟拆解',
    summary: '模拟：接入看图模型后，这里会写出视频讲了什么。',
    hook: '模拟：开头用一个反常画面制造好奇。',
    structure: shots.slice(0, 6).map((s, i) => `${s.start.toFixed(1)}–${s.end.toFixed(1)} 秒：${s.analysis?.purpose || PURPOSES[i % PURPOSES.length]}`),
    whyViral: ['模拟：情绪反转快', '模拟：画面信息密度高', '模拟：结尾留悬念'],
    remakeTips: ['模拟：保留开头 3 秒的节奏', '模拟：保留反转镜头的景别'],
    cast: [...castMap].map(([label, v], i) => ({ key: `c${i + 1}`, label: i === 0 ? '主角' : label, look: v.look, shots: v.shots })),
    scenes: [...sceneMap].map(([label, sh], i) => ({ key: `s${i + 1}`, label: label.replace('模拟：', ''), look: label, shots: sh })),
  };
}

export function originalMock({ idea, targetSeconds = 30, minDur = 3, maxDur = 6 }) {
  const sentences = String(idea || '一个故事')
    .split(/[。！？!?\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const target = Math.max(1, Number(targetSeconds) || 30);
  const n = Math.max(3, Math.min(12, Math.ceil(target / maxDur)));
  const base = Math.max(minDur, Math.min(maxDur, Math.floor((target / n) * 10) / 10));
  const durations = Array.from({ length: n }, () => base);
  let remainder = Math.round((target - durations.reduce((a, b) => a + b, 0)) * 10) / 10;
  for (let i = 0; i < durations.length && remainder > 0; i++) {
    const add = Math.min(maxDur - durations[i], remainder);
    durations[i] = Math.round((durations[i] + add) * 10) / 10;
    remainder = Math.round((remainder - add) * 10) / 10;
  }
  const shots = Array.from({ length: n }, (_, i) => ({
    duration: durations[i],
    shotSize: SIZES[i % SIZES.length],
    camera: CAMERAS[i % CAMERAS.length],
    action: `模拟：${sentences[i % sentences.length]}`,
    emotion: EMOTIONS[i % EMOTIONS.length],
    lighting: '模拟：暖色调',
    scene: i < n / 2 ? 's1' : 's2',
    cast: i % 3 === 2 ? ['c1', 'c2'] : ['c1'],
    dialogue: i === 0 ? '模拟：你知道吗？' : '',
    onScreenText: '',
  }));
  return {
    title: sentences[0] || '模拟原创',
    summary: `模拟：${sentences[0] || ''}`,
    hook: '模拟：开头抛出问题',
    cast: [
      { key: 'c1', label: '主角', look: '模拟：二十多岁，短发，白衬衫' },
      { key: 'c2', label: '配角', look: '模拟：三十多岁，戴眼镜，西装' },
    ],
    scenes: [
      { key: 's1', label: '办公室', look: '模拟：现代开放式办公室，白天' },
      { key: 's2', label: '街头', look: '模拟：城市街头，傍晚' },
    ],
    shots,
  };
}

/** 模拟助手：认几种常见说法，其余给出用法提示 */
function assistantMock({ message, project }) {
  const edits = [];
  const msg = String(message || '').trim();
  let m;
  if ((m = msg.match(/(?:把|将)?(.+?)(?:全部|都|统一)?(?:换成|改成|改为|变成)(.+)/))) {
    const from = m[1].replace(/^(所有|全部)/, '').trim();
    const to = m[2].trim();
    if (/场景/.test(from)) {
      for (const s of project.scenes) edits.push({ target: 'scene', id: s.id, field: 'look', value: to });
    } else if (/风格|画风/.test(from)) {
      edits.push({ target: 'project', field: 'style', value: to });
    } else {
      const c = project.cast.find((x) => from.includes(x.label) || (x.name && from.includes(x.name)));
      if (c) edits.push({ target: 'cast', id: c.id, field: 'look', value: to });
      else {
        for (const s of project.shots) {
          for (const f of ['action', 'dialogue', 'emotion', 'lighting']) {
            if (s[f] && s[f].includes(from)) edits.push({ target: 'shot', id: s.id, field: f, value: s[f].split(from).join(to) });
          }
        }
      }
    }
  }
  if (!edits.length) {
    return {
      reply: '（模拟助手）我现在只认几种说法，比如“把女主换成古装少女”“场景都改成下雨的晚上”“风格改成日系清新”。接入真对话模型后可以随便说。',
      edits: [],
    };
  }
  return { reply: `（模拟助手）准备改 ${edits.length} 处，确认后生效。`, edits };
}

/** 模拟改写：把旧称呼直接换成新名字 */
function adaptMock({ items = [] }) {
  return {
    shots: items.map((t) => {
      const o = { id: t.id };
      for (const f of ['action', 'emotion', 'lighting']) {
        let v = t.source[f] || '';
        for (const c of t.changes) for (const from of c.from) if (from && from !== c.to) v = v.split(from).join(c.to);
        o[f] = v;
      }
      return o;
    }),
  };
}

export async function chat({ purpose, mockData }) {
  const map = { shot: shotMock, report: reportMock, original: originalMock, assistant: assistantMock, adapt: adaptMock };
  const fn = map[purpose];
  const data = fn ? fn(mockData || {}) : { reply: '模拟：好' };
  return { text: JSON.stringify(data) };
}

export async function image({ prompt, outDir, name = 'img', ratio = '9:16', label }) {
  const { w, h } = frameSize(ratio, '480p');
  const out = path.join(outDir, `${name}-${Date.now()}.png`);
  await placeholderImage({ out, text: `模拟出图\n${label || prompt.slice(0, 30)}`, w, h, seed: name.length });
  return [out];
}

// 任务编号里带上参数：服务重启后也能接着“生成”
export async function videoSubmit(params) {
  return { taskId: JSON.stringify({ ts: Date.now(), ...params }) };
}

export async function videoPoll({ taskId, outFile }) {
  const t = JSON.parse(taskId);
  if (Date.now() - t.ts < 2500) return { status: 'running' };
  const { w, h } = frameSize(t.ratio, '480p');
  await mockVideo({
    out: outFile,
    duration: t.duration || 4,
    w,
    h,
    refVideo: t.videos?.[0]?.path,
    refImage: t.firstFrame || t.images?.[0],
    text: t.label || '',
    seed: t.seed || 0,
  });
  return { status: 'done', file: outFile };
}

export async function asr() {
  return [];
}

export async function test() {
  return '模拟模型随时可用，不花钱';
}
