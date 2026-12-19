// 换人换景后，按新人物、新场景改写每个镜头的描述。
// 原因：镜头描述（画面/情绪/光线）是从原片看出来的，里面写着原片人物的长相和穿着；
// 不改的话视频模型会照着文字把原片的人拍出来，参考图也压不住。
import { ADAPT_SYSTEM, adaptUser } from '../prompts.mjs';
import { chatWith } from '../providers/index.mjs';
import { getProject, updateProject } from '../store.mjs';
import { mapLimit } from '../util.mjs';

const FIELDS = ['action', 'emotion', 'lighting'];
const textOf = (s) => Object.fromEntries(FIELDS.map((f) => [f, String(s[f] || '')]));
const sameText = (a, b) => !!a && !!b && FIELDS.every((f) => (a[f] || '') === (b[f] || ''));

/** 人物/场景最初的样子：复刻是原片，原创是写分镜时的设定 */
function baseOf(p, it) {
  if (p.mode === 'remake') return { name: it.label, look: it.originalLook || '' };
  return it.base || { name: it.name || it.label, look: it.look || '' };
}

function changeOf(p, it, kind, prevName) {
  const b = baseOf(p, it);
  const to = it.name || it.label;
  const toLook = it.look || '';
  if (to === b.name && toLook === (b.look || '')) return null;
  return { kind, id: it.id, from: [...new Set([b.name, prevName].filter(Boolean))], fromLook: b.look || '', to, toLook };
}

/**
 * 算出哪些镜头要改写（纯函数，方便测试）。
 * todo：要请模型改写的；restore：人物又改回原样、文字没被用户动过，直接恢复。
 */
export function planAdapt(p, shotIds) {
  const todo = [];
  const restore = [];
  for (const s of p.shots) {
    if (shotIds && !shotIds.includes(s.id)) continue;
    if (s.promptOverride) continue; // 用户自己写了整段提示词，不动
    const prev = s.adapted?.names || {};
    const changes = [];
    for (const id of s.castIds || []) {
      const c = p.cast.find((x) => x.id === id);
      const ch = c && changeOf(p, c, 'cast', prev[id]);
      if (ch) changes.push(ch);
    }
    const sc = p.scenes.find((x) => x.id === s.sceneId);
    const chs = sc && changeOf(p, sc, 'scene', prev[sc.id]);
    if (chs) changes.push(chs);
    const sig = changes.length ? JSON.stringify(changes.map((c) => [c.id, c.to, c.toLook])) : '';
    if ((s.adapted?.sig || '') === sig) continue;
    const cur = textOf(s);
    const untouched = !!s.adapted && sameText(cur, s.adapted.text);
    if (!changes.length) {
      restore.push({ id: s.id, expect: cur, text: untouched && s.orig ? s.orig : null });
      continue;
    }
    todo.push({
      id: s.id,
      no: s.index + 1,
      changes,
      sig,
      // 上次改写后用户没动过：从最初的描述重新改；动过：在用户的版本上改
      source: untouched && s.orig ? s.orig : cur,
      expect: cur,
      setOrig: s.adapted ? null : cur,
      names: Object.fromEntries(changes.map((c) => [c.id, c.to])),
    });
  }
  return { todo, restore };
}

async function adaptNow(projectId, shotIds) {
  let p = await getProject(projectId);
  // 原创项目：记下人物/场景最初的设定（旧项目没有这个字段，就以现在为准）
  if (p.mode !== 'remake' && [...p.cast, ...p.scenes].some((x) => !x.base)) {
    p = await updateProject(projectId, (pp) => {
      for (const x of [...pp.cast, ...pp.scenes]) if (!x.base) x.base = { name: x.name || x.label, look: x.look || '' };
    });
  }
  const { todo, restore } = planAdapt(p, shotIds);
  if (restore.length) {
    await updateProject(projectId, (pp) => {
      for (const r of restore) {
        const s = pp.shots.find((x) => x.id === r.id);
        if (!s || !sameText(textOf(s), r.expect)) continue;
        if (r.text) Object.assign(s, r.text);
        delete s.adapted;
      }
    });
  }
  if (!todo.length) return { adapted: 0 };

  await updateProject(projectId, (pp) => {
    pp.adapting = { count: todo.length, at: new Date().toISOString() };
    pp.adaptError = null;
  });
  const chunks = [];
  for (let i = 0; i < todo.length; i += 8) chunks.push(todo.slice(i, i + 8));
  try {
    const results = await mapLimit(chunks, 2, async (items) => {
      const r = await chatWith('chat', {
        json: true,
        purpose: 'adapt',
        mockData: { items },
        maxTokens: 4096,
        messages: [
          { role: 'system', content: ADAPT_SYSTEM },
          { role: 'user', content: adaptUser(items) },
        ],
      });
      return Array.isArray(r?.shots) ? r.shots : [];
    });
    const out = new Map(results.flat().map((x) => [String(x?.id), x]));
    let done = 0;
    let skipped = 0;
    await updateProject(projectId, (pp) => {
      pp.adapting = null;
      for (const t of todo) {
        const s = pp.shots.find((x) => x.id === t.id);
        const o = out.get(t.id);
        if (!s || !o) continue;
        // 改写期间用户手动改过这个镜头：不覆盖，等下一轮
        if (!sameText(textOf(s), t.expect)) {
          skipped++;
          continue;
        }
        const text = Object.fromEntries(FIELDS.map((f) => [f, typeof o[f] === 'string' && o[f].trim() ? o[f].trim().slice(0, 2000) : t.source[f]]));
        if (t.setOrig) s.orig = t.setOrig;
        Object.assign(s, text);
        s.adapted = { sig: t.sig, text, names: t.names, at: new Date().toISOString() };
        done++;
      }
    });
    if (done + skipped < todo.length) throw new Error(`模型漏改了 ${todo.length - done - skipped} 个镜头，可以再试一次`);
    return { adapted: done };
  } catch (e) {
    await updateProject(projectId, (pp) => {
      pp.adapting = null;
      pp.adaptError = `按新人物改写镜头描述没成功：${e.message}`;
    }).catch(() => {});
    throw e;
  }
}

// 同一个项目同时只跑一轮；改人物时等 1.5 秒再跑，连着改几处只跑一次
const timers = new Map();
const running = new Map();

export function ensureAdapted(projectId, shotIds) {
  const prev = running.get(projectId) || Promise.resolve();
  const next = prev.catch(() => {}).then(() => adaptNow(projectId, shotIds));
  running.set(projectId, next);
  next.finally(() => running.get(projectId) === next && running.delete(projectId)).catch(() => {});
  return next;
}

export function scheduleAdapt(projectId) {
  clearTimeout(timers.get(projectId));
  timers.set(
    projectId,
    setTimeout(() => {
      timers.delete(projectId);
      ensureAdapted(projectId).catch(() => {});
    }, 1500),
  );
}
