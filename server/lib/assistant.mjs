// 聊天助手：把一句话要求变成对项目字段的修改提议；用户点“应用”才生效，可撤销。
import { chatWith } from './providers/index.mjs';
import { assistantSystem } from './prompts.mjs';
import { getProject, updateProject } from './store.mjs';
import { newId } from './util.mjs';

const FIELDS = {
  shot: ['shotSize', 'camera', 'action', 'emotion', 'lighting', 'dialogue', 'onScreenText', 'sceneId', 'castIds'],
  cast: ['name', 'look'],
  scene: ['name', 'look'],
  project: ['style'],
};

/** 只保留合法的修改，并补上“原来是什么”，界面好展示 */
function cleanEdits(p, edits) {
  const out = [];
  for (const e of Array.isArray(edits) ? edits : []) {
    const target = String(e?.target || '');
    const field = String(e?.field || '');
    if (!FIELDS[target]?.includes(field)) continue;
    let obj;
    let label;
    if (target === 'shot') {
      obj = p.shots.find((s) => s.id === e.id || s.index + 1 === Number(e.id));
      label = obj && `镜头 ${obj.index + 1}`;
    } else if (target === 'cast') {
      obj = p.cast.find((c) => c.id === e.id);
      label = obj && `人物「${obj.name || obj.label}」`;
    } else if (target === 'scene') {
      obj = p.scenes.find((c) => c.id === e.id);
      label = obj && `场景「${obj.name || obj.label}」`;
    } else {
      obj = p.output;
      label = '整体风格';
    }
    if (!obj) continue;
    let value = e.value;
    if (field === 'castIds') value = (Array.isArray(value) ? value : [value]).map(String).filter((id) => p.cast.some((c) => c.id === id));
    else if (field === 'sceneId') value = p.scenes.some((s) => s.id === value) ? value : null;
    else value = String(value ?? '');
    const from = obj[field];
    if (JSON.stringify(from) === JSON.stringify(value)) continue;
    out.push({ target, id: target === 'project' ? null : obj.id, field, value, from, label });
  }
  return out;
}

export async function ask(projectId, message) {
  const text = String(message || '').trim().slice(0, 2000);
  if (!text) throw new Error('说点什么吧');
  const p = await getProject(projectId);
  const history = p.chat.slice(-8).map((m) => ({ role: m.role, content: m.role === 'assistant' ? m.text : m.text }));
  const userMsg = { id: newId('m_'), role: 'user', text, ts: new Date().toISOString() };
  await updateProject(projectId, (pp) => {
    pp.chat.push(userMsg);
  });
  let reply;
  try {
    const r = await chatWith('chat', {
      json: true,
      purpose: 'assistant',
      mockData: { message: text, project: p },
      messages: [{ role: 'system', content: assistantSystem(p) }, ...history, { role: 'user', content: text }],
    });
    const edits = cleanEdits(p, r.edits);
    reply = { id: newId('m_'), role: 'assistant', text: String(r.reply || (edits.length ? `准备改 ${edits.length} 处。` : '好的。')), edits, applied: false, ts: new Date().toISOString() };
  } catch (e) {
    reply = { id: newId('m_'), role: 'assistant', text: `出错了：${e.message}`, edits: [], error: true, ts: new Date().toISOString() };
  }
  await updateProject(projectId, (pp) => {
    pp.chat.push(reply);
    if (pp.chat.length > 200) pp.chat = pp.chat.slice(-200);
  });
  return reply;
}

function snapshot(p) {
  return JSON.stringify({ cast: p.cast, scenes: p.scenes, shots: p.shots.map((s) => pick(s, FIELDS.shot.concat('id'))), style: p.output.style });
}

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

export async function applyEdits(projectId, messageId, decision = 'apply') {
  return updateProject(projectId, (p) => {
    const m = p.chat.find((x) => x.id === messageId);
    if (!m?.edits?.length || m.applied || m.dismissed) throw new Error('这条修改已经处理过了');
    if (decision === 'dismiss') {
      m.dismissed = true;
      return;
    }
    p.undo = [...(p.undo || []).slice(-19), { at: new Date().toISOString(), label: '助手修改', data: snapshot(p) }];
    for (const e of m.edits) {
      if (e.target === 'project') p.output[e.field] = e.value;
      else {
        const list = e.target === 'shot' ? p.shots : e.target === 'cast' ? p.cast : p.scenes;
        const obj = list.find((x) => x.id === e.id);
        if (obj) obj[e.field] = e.value;
      }
    }
    m.applied = true;
  });
}

export async function undo(projectId) {
  return updateProject(projectId, (p) => {
    const last = (p.undo || []).pop();
    if (!last) throw new Error('没有可以撤销的修改');
    const d = JSON.parse(last.data);
    p.cast = d.cast;
    p.scenes = d.scenes;
    p.output.style = d.style;
    for (const s of d.shots) {
      const cur = p.shots.find((x) => x.id === s.id);
      if (cur) Object.assign(cur, s);
    }
  });
}
