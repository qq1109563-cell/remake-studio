// 即梦 CLI（jimeng-novel）：用本机登录的即梦账号出图、出视频、转台词。
// 只调用 CLI 公开的命令；登录必须由账号主人在浏览器里授权。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDir, run } from '../util.mjs';

function env(cfg) {
  if (!cfg.configDir) return undefined;
  fs.mkdirSync(cfg.configDir, { recursive: true });
  // 实验：让 CLI 把登录信息存到单独的目录，和电脑上原有的登录分开
  return { APPDATA: cfg.configDir, XDG_CONFIG_HOME: cfg.configDir };
}

const cli = (cfg) => cfg.cliPath || 'jimeng-novel';
const team = (cfg) => ['--team-id', String(cfg.teamId || '0').trim() || '0'];

/** 运行 CLI 并解析 JSON 信封 {status,data,error,context} */
async function call(cfg, args, { timeoutMs = 120000, cwd } = {}) {
  const r = await run(cli(cfg), [...args, '--json'], { env: env(cfg), timeoutMs, cwd });
  const j = parseEnvelope(r.stdout);
  if (!j) throw new Error(`即梦 CLI 输出看不懂：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  if (j.error) {
    const e = j.error;
    throw new Error(`即梦：${e.message || e.code || '出错'}${e.hint ? `（${e.hint}）` : ''}`);
  }
  if (r.code !== 0 && !j.data) throw new Error(`即梦 CLI 出错：${(r.stderr || r.stdout).trim().slice(0, 300)}`);
  return j;
}

function parseEnvelope(stdout) {
  const t = stdout.trim();
  const tries = [t, t.slice(t.search(/^\{/m))];
  for (const s of tries) {
    try {
      return JSON.parse(s);
    } catch {}
  }
  return null;
}

export async function status(cfg) {
  try {
    const r = await run(cli(cfg), ['status'], { env: env(cfg), timeoutMs: 30000 });
    const text = (r.stdout + r.stderr).trim();
    // status 输出 {"logged_in":true,...}；不是 JSON 时按文字判断
    let flag;
    try {
      flag = JSON.parse(text.slice(text.indexOf('{'))).logged_in;
    } catch {}
    const loggedIn = r.code === 0 && (typeof flag === 'boolean' ? flag : !/未登录|not logged|login required|请先登录/i.test(text));
    let account = null;
    let credits = null;
    if (loggedIn) {
      try {
        account = (await call(cfg, ['account', 'get', ...team(cfg)], { timeoutMs: 30000 })).data;
      } catch {}
      try {
        credits = (await call(cfg, ['credit', 'get', ...team(cfg)], { timeoutMs: 30000 })).data;
      } catch {}
    }
    return { installed: true, loggedIn, text: text.slice(0, 500), account, credits };
  } catch (e) {
    return { installed: false, loggedIn: false, text: e.message };
  }
}

/** 打开浏览器授权；返回 CLI 打印出来的授权链接（如果有） */
export function login(cfg) {
  return new Promise((resolve) => {
    const child = spawn(cli(cfg), ['login', '--timeout', '10m'], {
      env: { ...process.env, ...(env(cfg) || {}) },
      windowsHide: true,
      detached: false,
    });
    let buf = '';
    let done = false;
    const finish = (r) => {
      if (!done) {
        done = true;
        resolve(r);
      }
    };
    const onData = (d) => {
      buf += d;
      const url = buf.match(/https?:\/\/\S+/)?.[0];
      if (url) finish({ started: true, url, text: buf.slice(0, 500) });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => finish({ started: false, error: e.message }));
    child.on('close', (code) => finish({ started: code === 0, finished: true, text: buf.slice(0, 500) }));
    setTimeout(() => finish({ started: true, text: buf.slice(0, 500) }), 8000);
  });
}

export async function logout(cfg) {
  const r = await run(cli(cfg), ['logout'], { env: env(cfg), timeoutMs: 30000 });
  return { ok: r.code === 0, text: (r.stdout + r.stderr).trim().slice(0, 300) };
}

/** 读模型列表（文本输出里每行 “key  名称”） */
export async function listModels(cfg, type) {
  const r = await run(cli(cfg), ['model', 'list', '--type', type, ...team(cfg)], { env: env(cfg), timeoutMs: 30000 });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().slice(0, 300));
  const out = [];
  for (const line of r.stdout.split('\n')) {
    const m = line.match(/^\s{2,}(\S+)\s{2,}(.+?)\s*$/);
    if (m) out.push({ id: m[1], label: m[2] });
  }
  return out;
}

export async function estimate(cfg, { model, duration, resolution, count }) {
  const args = ['credit', 'estimate', '--model-id', model, ...team(cfg)];
  if (duration) args.push('--duration', String(Math.round(duration)));
  if (resolution) args.push('--resolution', resolution);
  if (count) args.push('--count', String(count));
  const j = await call(cfg, args, { timeoutMs: 30000 });
  const total = Number(j.data?.total ?? j.data?.estimatedCredits ?? j.data?.items?.[0]?.estimatedCredits);
  return Number.isFinite(total) ? { amount: total, balance: j.data?.balance ?? null, unit: '积分' } : null;
}

/** 在返回里找某个字段（可能嵌在下一层） */
function findKey(o, keys, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return undefined;
  for (const k of keys) if (o[k]) return o[k];
  for (const v of Object.values(o)) {
    const r = findKey(v, keys, depth + 1);
    if (r) return r;
  }
  return undefined;
}

/** 提交已经扣分了：原始返回记一份，解析出问题也能手动 query-result 找回 */
function logSubmit(j) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(path.join(DATA_DIR, 'jimeng-submits.log'), `${new Date().toISOString()} ${JSON.stringify(j)}\n`);
  } catch {}
}

function submitResult(j) {
  logSubmit(j);
  const d = j.data || {};
  const threadId = findKey(d, ['thread_id', 'threadId']);
  const runId = findKey(d, ['run_id', 'runId']);
  if (!threadId || !runId) throw new Error(`即梦没有返回任务编号，原始返回已记在 jimeng-submits.log：${JSON.stringify(d).slice(0, 200)}`);
  return { taskId: JSON.stringify({ threadId, runId }), canvasId: findKey(d, ['projectId', 'project_id']) };
}

/**
 * 项目会记住上次用的画布，下次生成放进同一个画布。换了即梦账号后旧画布打不开（没有权限），
 * 提交前先查一下（只读、不花钱），打不开就不传，让即梦新建画布。
 */
async function usableCanvas(cfg, canvasId) {
  if (!canvasId) return undefined;
  try {
    await call(cfg, ['canvas', 'get', '--project-id', String(canvasId), ...team(cfg)], { timeoutMs: 30000 });
    return canvasId;
  } catch {
    return undefined;
  }
}

export async function videoSubmit(cfg, { model, prompt, images = [], videos = [], duration, ratio, resolution, canvasId, billing }) {
  const args = ['generate-video', '--model', model, '--prompt', prompt, ...team(cfg)];
  canvasId = await usableCanvas(cfg, canvasId);
  if (canvasId) args.push('--project-id', canvasId);
  if (duration) args.push('--duration', String(Math.round(duration)));
  if (ratio) args.push('--ratio', ratio);
  if (resolution) args.push('--resolution', resolution);
  for (const f of images) args.push('--image', f);
  for (const v of videos) if (v.path) args.push('--video', v.path);
  await billing?.onSubmitting?.();
  const j = await call(cfg, args, { timeoutMs: 5 * 60 * 1000 });
  await billing?.onSpent?.();
  return submitResult(j);
}

export async function imageSubmit(cfg, { model, prompt, refs = [], ratio, resolution, canvasId, billing }) {
  const args = ['generate-image', '--model', model, '--prompt', prompt, '--generate-image-count', '1', ...team(cfg)];
  canvasId = await usableCanvas(cfg, canvasId);
  if (canvasId) args.push('--project-id', canvasId);
  if (ratio) args.push('--ratio', ratio);
  if (resolution) args.push('--resolution', resolution);
  for (const f of refs) args.push('--image', f);
  await billing?.onSubmitting?.();
  const j = await call(cfg, args, { timeoutMs: 5 * 60 * 1000 });
  // CLI 成功提交即扣分，后续解析、查询失败不能返还。
  await billing?.onSpent?.();
  return submitResult(j);
}

/** 查任务；完成就下载到 outDir，返回文件路径 */
export async function poll(cfg, { taskId, outDir }) {
  const { threadId, runId } = JSON.parse(taskId);
  await ensureDir(outDir);
  const j = await call(cfg, ['query-result', '--thread-id', threadId, '--run-id', runId, '--out', outDir + path.sep, ...team(cfg)], { timeoutMs: 5 * 60 * 1000 });
  const d = j.data || {};
  const st = String(d.status || j.status || '').toLowerCase();
  const files = [...(d.videos || []), ...(d.images || [])].map((x) => x.output_path).filter(Boolean);
  if (files.length) return { status: 'done', files, credits: d.credits };
  if (/fail|error|cancel|reject|block/.test(st)) {
    const why = d.error_message || d.errorMessage || d.fail_reason || d.message || d.reason || d.canvas?.error_message;
    const vip = /会员/.test(String(why || '')) ? '（这个模型要开即梦会员才能用）' : '';
    return { status: 'failed', remoteFailed: true, error: why ? `即梦：${why}${vip}` : `即梦任务失败（${st}）` };
  }
  return { status: 'running' };
}

/** 转台词：返回 [{start,end,text}] */
export async function transcribe(cfg, { file }) {
  const j = await call(cfg, ['transcribe', '--file', file, '--wait', '180', ...team(cfg)], { timeoutMs: 6 * 60 * 1000 });
  const found = [];
  const walk = (o) => {
    if (Array.isArray(o)) {
      for (const x of o) {
        if (x && typeof x === 'object' && 'text' in x && ('start' in x || 'start_time' in x || 'begin' in x)) {
          const s = Number(x.start ?? x.start_time ?? x.begin);
          const e = Number(x.end ?? x.end_time ?? x.stop ?? s);
          found.push({ start: s > 1000 ? s / 1000 : s, end: e > 1000 ? e / 1000 : e, text: String(x.text).trim() });
        } else walk(x);
      }
    } else if (o && typeof o === 'object') for (const v of Object.values(o)) walk(v);
  };
  walk(j.data);
  return found;
}

export async function test(cfg) {
  const s = await status(cfg);
  if (!s.installed) throw new Error(`找不到即梦 CLI：${s.text}`);
  if (!s.loggedIn) throw new Error('即梦 CLI 已安装，但还没登录。点“登录即梦”在浏览器里授权。');
  return '即梦已登录，可以使用';
}
