// 复刻工坊 本地服务：只监听本机，提供接口、项目文件和打包好的网页。
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { applyEdits, ask, undo } from './lib/assistant.mjs';
import { checkTools } from './lib/ffmpeg.mjs';
import { ensureAdapted, scheduleAdapt } from './lib/pipeline/adapt.mjs';
import { analyzeRemake } from './lib/pipeline/analyze.mjs';
import { canUseOriginalAudio, composeFinal, hasDialogueChanged, missingShots, missingText } from './lib/pipeline/compose.mjs';
import { genModeOf, partPrompt, partRefs, partSeconds, partStatus, partsOf, spanOf } from './lib/pipeline/whole.mjs';
import { confirmQuote, frameReusable, frameState, genSeconds, makeQuote, promptFor, refsFor, resumeAll, resumePart, resumeShot } from './lib/pipeline/generate.mjs';
import { planOriginal } from './lib/pipeline/plan.mjs';
import { jimeng, listRemoteModels, testProvider, videoCaps } from './lib/providers/index.mjs';
import { deleteProvider, friendlyError, getProvider, loadSettings, mockSlots, publicSettings, quickConnect, resolveSlot, restoreSlots, updateGeneral, upsertProvider } from './lib/settings.mjs';
import { createProject, deleteProject, getProject, listProjects, projectDir, projectPath, readLedger, relPath, spentToday, updateProject } from './lib/store.mjs';
import { acquireDataLock, updateDataLock } from './lib/instance-lock.mjs';
import { DATA_DIR, ROOT, autoName, ensureDir, mimeOf, newId } from './lib/util.mjs';

const REQUESTED_PORT = Number(process.env.PORT || 5180);
const HOST = process.env.HOST || '127.0.0.1';
const WEB_DIST = path.join(ROOT, 'web', 'dist');
const MAX_VIDEO = 1024 * 1024 * 1024; // 1GB
const MAX_IMAGE = 30 * 1024 * 1024;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// ---------- 小工具 ----------
function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readBody(req, limit = 2 * 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw new HttpError(413, '内容太大');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, '请求格式不对');
  }
}

/** 把请求体直接写到文件（上传视频/图片用） */
async function saveUpload(req, file, limit) {
  const len = Number(req.headers['content-length'] || 0);
  if (len > limit) throw new HttpError(413, `文件太大，最大 ${Math.round(limit / 1024 / 1024)}MB`);
  await ensureDir(path.dirname(file));
  let size = 0;
  const guard = async function* (src) {
    for await (const c of src) {
      size += c.length;
      if (size > limit) throw new HttpError(413, `文件太大，最大 ${Math.round(limit / 1024 / 1024)}MB`);
      yield c;
    }
  };
  await pipeline(req, guard, fs.createWriteStream(file));
  if (!size) throw new HttpError(400, '文件是空的');
  return size;
}

function extOf(name, allowed, fallback) {
  const e = path.extname(String(name || '')).toLowerCase();
  return allowed.includes(e) ? e : fallback;
}

/** 静态文件，支持 Range（视频拖动进度条要用） */
async function serveFile(req, res, file, { cache = false } = {}) {
  let st;
  try {
    st = await fsp.stat(file);
    if (!st.isFile()) throw new Error();
  } catch {
    throw new HttpError(404, '文件不存在');
  }
  const headers = { 'Content-Type': mimeOf(file), 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'public, max-age=31536000, immutable' : 'no-cache' };
  const range = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
  if (range) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    if (!range[1]) end = st.size - 1;
    if (start >= st.size || start < 0) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    return pipeline(fs.createReadStream(file, { start, end }), res).catch(() => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(fs.createReadStream(file), res).catch(() => {});
}

// ---------- 给界面的项目视图 ----------
function shotStatus(s) {
  if (s.gen?.status === 'queued' || s.gen?.status === 'submitting' || s.gen?.status === 'running') return 'running';
  if (s.gen?.status === 'failed') return 'failed';
  return s.versions?.length ? 'done' : 'idle';
}

async function projectView(p) {
  const v = await resolveSlot('video');
  const caps = v ? videoCaps(v.provider, v.model) : null;
  const im = await resolveSlot('image');
  const out = structuredClone(p);
  delete out.undo;
  out.canUndo = !!p.undo?.length;
  out.shots = out.shots.map((s) => {
    const refs = v ? refsFor(p, s, v.provider, caps) : { video: null, images: [] };
    const ff = caps?.refMode === 'firstFrame';
    if (ff) refs.firstFrame = true;
    return {
      ...s,
      status: shotStatus(s),
      genSeconds: caps ? genSeconds(s, caps) : null,
      prompt: promptFor(p, s, refs),
      refs: { video: !!refs.video, images: ff ? [] : refs.images.map((r) => r.label), firstFrame: ff, frameReady: ff && frameReusable(p, s) },
      frameState: frameState(p, s),
    };
  });
  out.missing = missingShots(p);
  // 一体化：整条（或分几段）一次生成
  out.genMode = genModeOf(p);
  out.parts = partsOf(p, caps || { maxDuration: 15 }).map((part) => {
    const refs = v ? partRefs(p, part, v.provider, caps) : { video: null, images: [] };
    const ff = caps?.refMode === 'firstFrame';
    if (ff) refs.firstFrame = true;
    const span = spanOf(p, part);
    return {
      ...part,
      status: partStatus(part),
      start: span.start,
      end: span.end,
      duration: Math.round(span.duration * 10) / 10,
      genSeconds: caps ? partSeconds(p, part, caps) : null,
      prompt: partPrompt(p, part, refs, caps),
      refs: { video: !!refs.video, images: ff ? [] : refs.images.map((r) => r.label), firstFrame: ff },
    };
  });
  out.missingText = await missingText(p, caps);
  out.mockSlots = mockSlots(await loadSettings());
  out.video = v ? { provider: v.provider.name, providerType: v.provider.type, model: v.model.label || v.model.id, price: v.model.price, priceUnit: v.model.priceUnit, caps, motionRef: caps.maxVideoRefs > 0 } : null;
  out.image = im ? { provider: im.provider.name, providerType: im.provider.type, model: im.model.label || im.model.id, price: im.model.price, priceUnit: im.model.priceUnit } : null;
  return out;
}

// ---------- 路由 ----------
const routes = [];
const route = (method, pattern, fn) => routes.push({ method, re: new RegExp(`^${pattern}$`), fn });

route('GET', '/api/status', async () => {
  const s = await loadSettings();
  return { dataDir: DATA_DIR, tools: await checkTools(), spentToday: Math.round((await spentToday()) * 100) / 100, budget: s.budget };
});

// 设置
route('GET', '/api/settings', async () => publicSettings());
route('PUT', '/api/settings', async (req) => {
  await updateGeneral(await readBody(req));
  return publicSettings();
});
route('POST', '/api/providers', async (req) => {
  const id = await upsertProvider(await readBody(req));
  return { id, settings: await publicSettings() };
});
// 快速接入：选厂商、填 Key，自动配好每一步，再逐项测一下（对话测试会发一句很短的话）
route('POST', '/api/providers/quick', async (req) => {
  const b = await readBody(req);
  let r;
  try {
    r = await quickConnect({ type: String(b.type || ''), config: b.config || {}, use: Array.isArray(b.use) ? b.use : undefined });
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  const s = await loadSettings();
  const tests = [];
  for (const a of r.assigned) {
    const slot = s.slots[a.slot];
    try {
      tests.push({ ...a, ok: true, message: await testProvider(slot.provider, slot.model, a.slot) });
    } catch (e) {
      tests.push({ ...a, ok: false, message: friendlyError(e.message) });
    }
  }
  // 没通过的步骤不切换，还用原来的
  await restoreSlots(r.prev, tests.filter((t) => !t.ok).map((t) => t.slot));
  return { id: r.id, tests, settings: await publicSettings() };
});
route('DELETE', '/api/providers/([\\w]+)', async (req, m) => {
  await deleteProvider(m[1]);
  return publicSettings();
});
route('POST', '/api/providers/([\\w]+)/test', async (req, m) => {
  const b = await readBody(req);
  try {
    return { ok: true, message: await testProvider(m[1], b.model, b.kind) };
  } catch (e) {
    return { ok: false, message: e.message };
  }
});
route('GET', '/api/providers/([\\w]+)/jimeng/status', async (req, m) => {
  const p = await getProvider(m[1]);
  if (p?.type !== 'jimeng') throw new HttpError(400, '不是即梦');
  return jimeng.status(p.config);
});
route('POST', '/api/providers/([\\w]+)/jimeng/login', async (req, m) => {
  const p = await getProvider(m[1]);
  if (p?.type !== 'jimeng') throw new HttpError(400, '不是即梦');
  return jimeng.login(p.config);
});
route('POST', '/api/providers/([\\w]+)/jimeng/logout', async (req, m) => {
  const p = await getProvider(m[1]);
  if (p?.type !== 'jimeng') throw new HttpError(400, '不是即梦');
  return jimeng.logout(p.config);
});
route('GET', '/api/providers/([\\w]+)/jimeng/models', async (req, m) => {
  const p = await getProvider(m[1]);
  if (p?.type !== 'jimeng') throw new HttpError(400, '不是即梦');
  const [image, video] = await Promise.all([jimeng.listModels(p.config, 'image'), jimeng.listModels(p.config, 'video')]);
  return { image, video };
});
route('GET', '/api/providers/([\\w]+)/models', async (req, m) => ({ models: await listRemoteModels(m[1]) }));
route('GET', '/api/ledger', async () => readLedger());

// 项目
route('GET', '/api/projects', async () => listProjects());
route('POST', '/api/projects', async (req) => {
  const b = await readBody(req);
  const s = await loadSettings();
  if (b.mode !== 'original') throw new HttpError(400, '复刻项目请用上传视频的方式创建');
  const idea = String(b.idea || '').trim();
  if (idea.length < 4) throw new HttpError(400, '想法写得太短了，多说几句');
  const p = await createProject({
    mode: 'original',
    title: String(b.title || '').slice(0, 120),
    idea: idea.slice(0, 20000),
    settings: { ratio: b.ratio || s.defaults.ratio, resolution: b.resolution || s.defaults.resolution, targetSeconds: Math.min(300, Math.max(5, Number(b.targetSeconds) || 30)), style: String(b.style || '').slice(0, 200), useOriginalMotion: false },
  });
  planOriginal(p.id);
  return { id: p.id };
});
// 上传视频创建复刻项目：请求体就是视频文件，文件名放在 x-filename 头里
route('POST', '/api/projects/upload', async (req) => {
  const s = await loadSettings();
  const name = decodeURIComponent(String(req.headers['x-filename'] || 'video.mp4'));
  const p = await createProject({ mode: 'remake', title: path.basename(name, path.extname(name)).slice(0, 30) || '未命名复刻', settings: { resolution: s.defaults.resolution, useOriginalMotion: s.defaults.useOriginalMotion } });
  const file = path.join(projectDir(p.id), `source${extOf(name, ['.mp4', '.mov', '.webm', '.mkv', '.m4v'], '.mp4')}`);
  try {
    await saveUpload(req, file, MAX_VIDEO);
  } catch (e) {
    await deleteProject(p.id);
    throw e;
  }
  await updateProject(p.id, (pp) => {
    pp.source = { file: relPath(p.id, file), name };
    pp.job = { type: 'analyze', status: 'running', step: '排队', progress: 0, message: '准备拆解' };
  });
  analyzeRemake(p.id);
  return { id: p.id };
});
route('GET', '/api/projects/([\\w]+)', async (req, m) => projectView(await mustProject(m[1])));
route('PATCH', '/api/projects/([\\w]+)', async (req, m) => {
  const b = await readBody(req);
  const current = await mustProject(m[1]);
  if (b.output?.genMode && b.output.genMode !== current.output?.genMode) {
    const active = [...(current.shots || []), ...(current.parts || [])].some((x) => ['queued', 'submitting', 'running'].includes(x.gen?.status));
    if (active) throw new HttpError(409, '有生成任务正在进行，完成或失败后才能切换生成方式');
  }
  await updateProject(m[1], (p) => {
    if (typeof b.title === 'string') p.title = b.title.slice(0, 120);
    if (b.output) {
      for (const k of ['style', 'ratio', 'resolution']) if (typeof b.output[k] === 'string') p.output[k] = b.output[k].slice(0, 200);
      if (typeof b.output.useOriginalMotion === 'boolean') p.output.useOriginalMotion = b.output.useOriginalMotion;
      if (b.output.genMode === 'whole' || b.output.genMode === 'shots') p.output.genMode = b.output.genMode;
    }
  });
  return projectView(await getProject(m[1]));
});
route('DELETE', '/api/projects/([\\w]+)', async (req, m) => {
  await mustProject(m[1]);
  await deleteProject(m[1]);
  return { ok: true };
});
route('POST', '/api/projects/([\\w]+)/retry', async (req, m) => {
  const p = await mustProject(m[1]);
  if (p.job?.status === 'running') throw new HttpError(409, '正在处理，等它做完');
  if (p.mode === 'remake') analyzeRemake(p.id);
  else planOriginal(p.id);
  return { ok: true };
});

const SHOT_FIELDS = ['shotSize', 'camera', 'action', 'emotion', 'lighting', 'dialogue', 'onScreenText', 'sceneId', 'castIds', 'promptOverride', 'selectedVersion'];
route('PATCH', '/api/projects/([\\w]+)/shots/([\\w]+)', async (req, m) => {
  const b = await readBody(req);
  await mustProject(m[1]);
  await updateProject(m[1], (p) => {
    const s = p.shots.find((x) => x.id === m[2]);
    if (!s) throw new HttpError(404, '找不到这个镜头');
    for (const k of SHOT_FIELDS) {
      if (!(k in b)) continue;
      if (k === 'castIds') s.castIds = (Array.isArray(b.castIds) ? b.castIds : []).filter((id) => p.cast.some((c) => c.id === id));
      else if (k === 'sceneId') s.sceneId = p.scenes.some((x) => x.id === b.sceneId) ? b.sceneId : null;
      else if (k === 'promptOverride') s.promptOverride = b.promptOverride === null ? null : String(b.promptOverride).slice(0, 15000);
      else if (k === 'selectedVersion') s.selectedVersion = s.versions.some((v) => v.id === b.selectedVersion) ? b.selectedVersion : s.selectedVersion;
      else s[k] = String(b[k] ?? '').slice(0, 2000);
    }
  });
  scheduleAdapt(m[1]);
  return projectView(await getProject(m[1]));
});

for (const [seg, key, prefix] of [['cast', 'cast', 'c_'], ['scenes', 'scenes', 'sc_']]) {
  route('POST', `/api/projects/([\\w]+)/${seg}`, async (req, m) => {
    const b = await readBody(req);
    await mustProject(m[1]);
    await updateProject(m[1], (p) => {
      p[key].push({ id: newId(prefix), label: String(b.label || (key === 'cast' ? '新人物' : '新场景')).slice(0, 30), originalLook: '', name: String(b.name || '').slice(0, 30), look: String(b.look || '').slice(0, 1000), image: null, originalImage: null });
    });
    scheduleAdapt(m[1]);
    return projectView(await getProject(m[1]));
  });
  route('PATCH', `/api/projects/([\\w]+)/${seg}/([\\w]+)`, async (req, m) => {
    const b = await readBody(req);
    await mustProject(m[1]);
    await updateProject(m[1], (p) => {
      const it = p[key].find((x) => x.id === m[2]);
      if (!it) throw new HttpError(404, '找不到');
      if (typeof b.name === 'string') {
        it.name = b.name.slice(0, 30);
        it.autoName = false;
      }
      // 复刻时清空“新的样子”就是保持原片的样子
      if (typeof b.look === 'string') it.look = b.look.trim() ? b.look.slice(0, 1000) : p.mode === 'remake' ? it.originalLook || '' : '';
      // 复刻时只写了新样子、没起名字：自动取个称呼；改回原样就去掉自动称呼
      if (p.mode === 'remake' && typeof b.look === 'string' && (!it.name || it.autoName)) {
        const changed = !!it.look.trim() && it.look.trim() !== String(it.originalLook || '').trim();
        it.name = changed ? autoName(it.look, key === 'cast' ? 'cast' : 'scene') : '';
        it.autoName = changed;
      }
      if (b.image === null) it.image = null;
    });
    scheduleAdapt(m[1]);
    return projectView(await getProject(m[1]));
  });
  route('DELETE', `/api/projects/([\\w]+)/${seg}/([\\w]+)`, async (req, m) => {
    await mustProject(m[1]);
    await updateProject(m[1], (p) => {
      p[key] = p[key].filter((x) => x.id !== m[2]);
      for (const s of p.shots) {
        s.castIds = s.castIds.filter((id) => id !== m[2]);
        if (s.sceneId === m[2]) s.sceneId = null;
      }
    });
    scheduleAdapt(m[1]);
    return projectView(await getProject(m[1]));
  });
  route('PUT', `/api/projects/([\\w]+)/${seg}/([\\w]+)/image`, async (req, m) => {
    const p = await mustProject(m[1]);
    if (!p[key].some((x) => x.id === m[2])) throw new HttpError(404, '找不到');
    const name = decodeURIComponent(String(req.headers['x-filename'] || 'image.png'));
    const file = path.join(projectDir(m[1]), 'refs', `${m[2]}-upload-${Date.now()}${extOf(name, ['.png', '.jpg', '.jpeg', '.webp'], '.png')}`);
    await saveUpload(req, file, MAX_IMAGE);
    await updateProject(m[1], (pp) => {
      const it = pp[key].find((x) => x.id === m[2]);
      it.image = relPath(m[1], file);
      it.imageJob = null;
    });
    return projectView(await getProject(m[1]));
  });
}

route('POST', '/api/projects/([\\w]+)/adapt', async (req, m) => {
  await mustProject(m[1]);
  try {
    await ensureAdapted(m[1]);
  } catch {}
  return projectView(await getProject(m[1]));
});
route('POST', '/api/projects/([\\w]+)/quote', async (req, m) => {
  await mustProject(m[1]);
  try { return await makeQuote(m[1], await readBody(req)); }
  catch (e) { if (/同一份报价不能同时/.test(e.message)) throw new HttpError(409, e.message); throw e; }
});
route('POST', '/api/projects/([\\w]+)/generate', async (req, m) => {
  await mustProject(m[1]);
  const b = await readBody(req);
  try {
    return await confirmQuote(m[1], String(b.quoteId || ''), { autoCompose: b.autoCompose === true });
  } catch (e) {
    throw new HttpError(/同时包含镜头|不能同时报价/.test(e.message) ? 409 : 400, e.message);
  }
});
// 自己上传首帧（首帧模式）：上传的首帧一直用，直到换掉或删掉
route('PUT', '/api/projects/([\\w]+)/shots/([\\w]+)/frame', async (req, m) => {
  const p = await mustProject(m[1]);
  const shot = p.shots.find((x) => x.id === m[2]);
  if (!shot) throw new HttpError(404, '找不到这个镜头');
  if (shot.frameJob?.status === 'running' || ['queued', 'running'].includes(shot.gen?.status)) throw new HttpError(409, '这个镜头正在生成，等它好了再换首帧');
  const name = decodeURIComponent(String(req.headers['x-filename'] || 'frame.png'));
  const file = path.join(projectDir(m[1]), 'shots', m[2], `frame-upload-${Date.now()}${extOf(name, ['.png', '.jpg', '.jpeg', '.webp'], '.png')}`);
  await ensureDir(path.dirname(file));
  await saveUpload(req, file, MAX_IMAGE);
  await updateProject(m[1], (pp) => {
    const s = pp.shots.find((x) => x.id === m[2]);
    s.frame = { file: relPath(m[1], file), manual: true, createdAt: new Date().toISOString() };
    s.frameJob = null;
  });
  return projectView(await getProject(m[1]));
});
route('DELETE', '/api/projects/([\\w]+)/shots/([\\w]+)/frame', async (req, m) => {
  await mustProject(m[1]);
  await updateProject(m[1], (pp) => {
    const s = pp.shots.find((x) => x.id === m[2]);
    if (!s) throw new HttpError(404, '找不到这个镜头');
    s.frame = null;
    s.frameJob = null;
  });
  return projectView(await getProject(m[1]));
});
// 一体化的段：改提示词、选版本（段还没存过就先存上）
route('PATCH', '/api/projects/([\\w]+)/parts/([\\w]+)', async (req, m) => {
  const b = await readBody(req);
  const p0 = await mustProject(m[1]);
  const v = await resolveSlot('video');
  const planned = partsOf(p0, v ? videoCaps(v.provider, v.model) : { maxDuration: 15 }).find((x) => x.id === m[2]);
  await updateProject(m[1], (p) => {
    p.parts ||= [];
    let part = p.parts.find((x) => x.id === m[2]);
    if (!part) {
      if (!planned) throw new HttpError(404, '找不到这一段');
      p.parts.push((part = { id: planned.id, shotIds: planned.shotIds, versions: [], selectedVersion: null, gen: null, promptOverride: null }));
    }
    if ('promptOverride' in b) part.promptOverride = b.promptOverride === null ? null : String(b.promptOverride).slice(0, 15000);
    if ('selectedVersion' in b && part.versions.some((x) => x.id === b.selectedVersion)) part.selectedVersion = b.selectedVersion;
  });
  return projectView(await getProject(m[1]));
});
route('POST', '/api/projects/([\\w]+)/parts/([\\w]+)/resume', async (req, m) => {
  await mustProject(m[1]);
  await resumePart(m[1], m[2]);
  return { ok: true };
});
route('POST', '/api/projects/([\\w]+)/shots/([\\w]+)/resume', async (req, m) => {
  await mustProject(m[1]);
  await resumeShot(m[1], m[2]);
  return { ok: true };
});
route('POST', '/api/projects/([\\w]+)/compose', async (req, m) => {
  const p = await mustProject(m[1]);
  if (p.job?.status === 'running') throw new HttpError(409, '正在处理，等它做完');
  const miss = await missingText(p);
  if (miss) throw new HttpError(400, miss);
  const b = await readBody(req);
  const originalAudio = b.originalAudio === true;
  const forceOriginalAudio = b.forceOriginalAudio === true;
  if (originalAudio && canUseOriginalAudio(p) && hasDialogueChanged(p) && !forceOriginalAudio) {
    throw new HttpError(400, '你修改了台词，使用原片声音不会替换成新台词；如确认仍要使用原片声音，请明确确认后再合成');
  }
  await updateProject(m[1], (pp) => {
    pp.job = { type: 'compose', status: 'running', step: '合成', progress: 0, message: '准备合成' };
  });
  composeFinal(m[1], { subtitles: b.subtitles !== false, originalAudio, forceOriginalAudio });
  return { ok: true };
});
route('POST', '/api/projects/([\\w]+)/assistant', async (req, m) => {
  await mustProject(m[1]);
  const b = await readBody(req);
  await ask(m[1], b.message);
  return projectView(await getProject(m[1]));
});
route('POST', '/api/projects/([\\w]+)/assistant/([\\w]+)', async (req, m) => {
  await mustProject(m[1]);
  const b = await readBody(req);
  try {
    await applyEdits(m[1], m[2], b.decision === 'dismiss' ? 'dismiss' : 'apply');
    scheduleAdapt(m[1]);
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  return projectView(await getProject(m[1]));
});
route('POST', '/api/projects/([\\w]+)/undo', async (req, m) => {
  await mustProject(m[1]);
  try {
    await undo(m[1]);
    scheduleAdapt(m[1]);
  } catch (e) {
    throw new HttpError(400, e.message);
  }
  return projectView(await getProject(m[1]));
});

async function mustProject(id) {
  try {
    return await getProject(id);
  } catch {
    throw new HttpError(404, '找不到这个项目');
  }
}

// ---------- 服务 ----------
const server = http.createServer(async (req, res) => {
  try {
    let url;
    let p;
    try {
      url = new URL(req.url, 'http://local');
      p = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, '请求地址格式不对');
    }
    // 只认本机地址，防止别的网站通过改 DNS 的办法读本地接口
    const host = String(req.headers.host || '').replace(/:\d+$/, '');
    if (HOST === '127.0.0.1' && !['127.0.0.1', 'localhost', '[::1]'].includes(host)) throw new HttpError(403, '只允许本机访问');
    // 只接受本机页面发来的写请求，防止别的网站借浏览器调用本地接口
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) throw new HttpError(403, '不允许的来源');
    }
    if (p.startsWith('/api/')) {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = p.match(r.re);
        if (m) return send(res, 200, await r.fn(req, m, url));
      }
      throw new HttpError(404, '没有这个接口');
    }
    if (p.startsWith('/files/')) {
      const [, , pid, ...rest] = p.split('/');
      return await serveFile(req, res, projectPath(pid, rest.join('/')));
    }
    // 网页
    const rel = p === '/' ? 'index.html' : p.slice(1);
    const file = path.resolve(WEB_DIST, rel);
    if (file.startsWith(WEB_DIST) && fs.existsSync(file) && fs.statSync(file).isFile()) {
      return await serveFile(req, res, file, { cache: rel.startsWith('assets/') });
    }
    const index = path.join(WEB_DIST, 'index.html');
    if (fs.existsSync(index)) return await serveFile(req, res, index);
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('网页还没打包：在 web 目录运行 npm run build');
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: e.message || '出错了' });
    else res.end();
  }
});

let actualPort = REQUESTED_PORT;
function appUrl() {
  return `http://127.0.0.1:${actualPort}`;
}
function openBrowser() {
  if (process.env.OPEN_BROWSER !== '1') return;
  const url = appUrl();
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // 5180 被其它程序占用时自动选一个本机临时端口，避免误打开或占用既有服务。
    if (actualPort === REQUESTED_PORT) {
      actualPort = 0;
      server.listen(0, HOST);
      return;
    }
    console.error(`启动失败：端口 ${actualPort} 也被占用，请换一个端口后再试。`);
    process.exitCode = 1;
    return;
  }
  console.error('启动失败：', e.message);
  process.exit(1);
});

async function startServer() {
  let dataLock;
  try {
    dataLock = await acquireDataLock(REQUESTED_PORT);
  } catch (e) {
    if (e.existingPort) {
      actualPort = e.existingPort;
      console.log(`复刻工坊已经在运行：${appUrl()}`);
      openBrowser();
      process.exit(0);
    }
    console.error(e.message);
    process.exit(1);
  }
  // 拿到锁就挂上释放：之后不论是正常退出、Ctrl+C 还是点 X 关窗，都同步删掉自己的锁。
  process.once('exit', () => dataLock.release());
  process.once('SIGINT', () => { dataLock.release(); process.exit(0); });
  process.once('SIGTERM', () => { dataLock.release(); process.exit(0); });
  process.once('SIGHUP', () => { dataLock.release(); process.exit(0); });
  process.once('SIGBREAK', () => { dataLock.release(); process.exit(0); });
  // Windows 子进程无法从外部可靠地产生 Ctrl-Break；测试通过 IPC 触发同一关闭路径。
  if (process.env.REMAKE_TEST_SIGNAL === '1' && process.send) {
    process.once('message', (message) => {
      if (message === 'close-window') process.emit('SIGBREAK');
    });
  }
  server.listen(REQUESTED_PORT, HOST, async () => {
  actualPort = server.address()?.port || REQUESTED_PORT;
  await updateDataLock(dataLock, actualPort);
  console.log(`复刻工坊已启动：${appUrl()}${actualPort !== REQUESTED_PORT ? `（端口 ${REQUESTED_PORT} 被占用，已自动换用 ${actualPort}）` : ''}`);
  const tools = await checkTools();
  if (!tools.ffmpeg) console.warn('找不到 ffmpeg：请把 ffmpeg.exe 和 ffprobe.exe 放到 bin 目录');
  await resumeAll();
  openBrowser();
  });
}
startServer();
