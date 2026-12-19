// 项目数据：每个项目一个文件夹，project.json 记录全部状态，素材放在同一个文件夹里。
import fsp from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR, PROJECTS_DIR, ensureDir, newId, readJSON, todayKey, writeJSON } from './util.mjs';

const cache = new Map();
const locks = new Map();

export const projectDir = (id) => {
  if (!/^[a-z0-9_]+$/i.test(id)) throw new Error('项目编号不对');
  return path.join(PROJECTS_DIR, id);
};
const projectFile = (id) => path.join(projectDir(id), 'project.json');

/** 项目内文件的相对路径 → 绝对路径（防止 ../ 越界） */
export function projectPath(id, rel) {
  const dir = projectDir(id);
  const abs = path.resolve(dir, rel);
  if (!abs.startsWith(dir + path.sep)) throw new Error('路径不在项目里');
  return abs;
}

export function relPath(id, abs) {
  return path.relative(projectDir(id), abs).replace(/\\/g, '/');
}

export async function listProjects() {
  await ensureDir(PROJECTS_DIR);
  const ids = (await fsp.readdir(PROJECTS_DIR, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
  const out = [];
  for (const id of ids) {
    try {
      const p = await getProject(id);
      // 一体化：生成好的段覆盖到的镜头也算生成好了
      const covered = new Set(p.output?.genMode === 'shots' ? [] : (p.parts || []).filter((x) => x.versions?.length).flatMap((x) => x.shotIds));
      const done = p.shots.filter((s) => (p.output?.genMode === 'shots' ? s.versions?.length : covered.has(s.id))).length;
      out.push({
        id: p.id,
        title: p.title,
        mode: p.mode,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        shots: p.shots.length,
        done,
        cover: p.cover || p.shots.find((s) => s.keyframe)?.keyframe || p.shots.find((s) => s.versions?.length)?.versions.at(-1).thumb || null,
        job: p.job?.status === 'running' ? p.job : null,
        hasFinal: !!p.final?.file,
        // 给首页看的状态：拆解中 / 拆解失败 / 待生成 / 生成中 / 已出片
        stage: p.job?.status === 'running' ? (p.job.type === 'compose' ? 'composing' : 'analyzing') : p.job?.status === 'failed' && p.job.type !== 'compose' ? 'failed' : (p.parts || []).some((x) => ['queued', 'submitting', 'running'].includes(x.gen?.status)) || p.shots.some((s) => ['queued', 'submitting', 'running'].includes(s.gen?.status)) ? 'generating' : p.final?.file ? 'final' : 'ready',
      });
    } catch {}
  }
  return out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export async function getProject(id) {
  if (cache.has(id)) return cache.get(id);
  const p = await readJSON(projectFile(id));
  cache.set(id, p);
  return p;
}

function withProjectLock(id, fn) {
  const prev = locks.get(id) || Promise.resolve();
  const next = prev.then(() => getProject(id)).then(fn);
  locks.set(id, next.catch(() => {}));
  return next;
}

/** 在项目锁内读取快照，报价/扫描不会落盘或刷新排序。 */
export function inspectProject(id, fn) {
  return withProjectLock(id, (p) => fn(structuredClone(p)));
}

/** 串行修改项目，避免几个后台任务同时写坏 */
export function updateProject(id, fn, { touch = true } = {}) {
  return withProjectLock(id, async (p) => {
    const r = await fn(p);
    if (touch) p.updatedAt = new Date().toISOString();
    await writeJSON(projectFile(id), p);
    return r === undefined ? p : r;
  });
}

export async function createProject({ mode, title, idea, settings }) {
  const id = newId('pj_');
  const now = new Date().toISOString();
  const p = {
    id,
    mode, // remake | original
    title: title || (mode === 'remake' ? '未命名复刻' : '未命名原创'),
    createdAt: now,
    updatedAt: now,
    source: null,
    idea: idea || null,
    output: {
      ratio: settings?.ratio || '9:16',
      resolution: settings?.resolution || '720p',
      useOriginalMotion: settings?.useOriginalMotion ?? true,
      targetSeconds: settings?.targetSeconds || 30,
      style: settings?.style || '',
    },
    report: null, // 拆解报告：爆点、结构
    cast: [],
    scenes: [],
    shots: [],
    final: null,
    chat: [],
    undo: [],
    job: null,
  };
  await ensureDir(projectDir(id));
  await writeJSON(projectFile(id), p);
  cache.set(id, p);
  return p;
}

export async function deleteProject(id) {
  cache.delete(id);
  await fsp.rm(projectDir(id), { recursive: true, force: true });
}

/** 设置后台任务进度（界面轮询显示） */
export function setJob(id, job) {
  return updateProject(id, (p) => {
    p.job = job ? { ...p.job, ...job, updatedAt: new Date().toISOString() } : null;
  });
}

// ---------- 花费记录 ----------
const LEDGER = path.join(DATA_DIR, 'ledger.json');
let ledgerLock = Promise.resolve();

export async function readLedger() {
  const l = await readJSON(LEDGER, { entries: [], reservations: [] });
  return { entries: Array.isArray(l.entries) ? l.entries : [], reservations: Array.isArray(l.reservations) ? l.reservations : [] };
}

function withLedgerLock(fn) {
  const next = ledgerLock.then(fn);
  ledgerLock = next.catch(() => {});
  return next;
}

export function addLedger(entry) {
  return withLedgerLock(async () => {
    const l = await readLedger();
    l.entries.push({ ts: new Date().toISOString(), day: todayKey(), ...entry });
    if (l.entries.length > 5000) l.entries = l.entries.slice(-5000);
    await writeJSON(LEDGER, l);
  });
}

function sumToday(l, day = todayKey()) {
  const settled = l.entries.filter((e) => e.day === day).reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const reserved = l.reservations.filter((r) => r.day === day).reduce((s, r) => s + (Number(r.amount) || 0), 0);
  return Math.round((settled + reserved) * 100) / 100;
}

export function spentToday() {
  return withLedgerLock(async () => sumToday(await readLedger()));
}

/** 原子检查每日上限并持久化预算预占；返回与 items 一一对应的 reservationId 数组 */
export function reserveBudget({ dailyLimit, unit, items, quoteId, projectId }) {
  return withLedgerLock(async () => {
    const l = await readLedger();
    const day = todayKey();
    const spent = sumToday(l, day);
    const needed = Math.round(items.filter((i) => i.unit === unit).reduce((n, i) => n + (Number(i.amount) || 0), 0) * 100) / 100;
    if (dailyLimit > 0 && spent + needed > dailyLimit) {
      throw new Error(`超过今天的花费上限（已花或已预占 ${spent.toFixed(2)}，上限 ${dailyLimit} ${unit}）。可以去“模型设置”里调高。`);
    }
    const now = new Date().toISOString();
    const ids = items.map((i) => {
      const id = newId('res_');
      l.reservations.push({
        id,
        quoteId,
        projectId,
        kind: i.kind,
        targetId: i.id,
        day,
        amount: i.unit === unit ? Number(i.amount) || 0 : 0,
        rawAmount: Number(i.amount) || 0,
        unit: i.unit,
        providerId: i.providerId,
        modelId: i.modelId,
        billingState: 'reserved',
        createdAt: now,
      });
      return id;
    });
    await writeJSON(LEDGER, l);
    return ids;
  });
}

/** 任务完成结算：移除预占并记入账本（同一 reservationId 不重复记账） */
export function settleReservation(reservationId, entry) {
  return withLedgerLock(async () => {
    const l = await readLedger();
    if (reservationId) {
      l.reservations = l.reservations.filter((r) => r.id !== reservationId);
      if (l.entries.some((e) => e.reservationId === reservationId)) {
        await writeJSON(LEDGER, l);
        return;
      }
    }
    l.entries.push({ ts: new Date().toISOString(), day: todayKey(), ...(reservationId ? { reservationId } : {}), ...entry });
    if (l.entries.length > 5000) l.entries = l.entries.slice(-5000);
    await writeJSON(LEDGER, l);
  });
}

/** 仅用于明确未提交到远端的失败，释放对应预占额度 */
export function releaseReservation(reservationId, { onlyReserved = false } = {}) {
  if (!reservationId) return Promise.resolve();
  return withLedgerLock(async () => {
    const l = await readLedger();
    const before = l.reservations.length;
    l.reservations = l.reservations.filter((r) => r.id !== reservationId || ['submitting', 'submitted', 'spent'].includes(r.billingState) || (onlyReserved && r.billingState !== 'reserved'));
    if (l.reservations.length !== before) await writeJSON(LEDGER, l);
  });
}

/** 写在实际调用前；写失败则不能调用厂商。spent 在下载/项目写入前持久化。 */
export function markReservation(reservationId, billingState, submission = null) {
  if (!reservationId) return Promise.resolve();
  return withLedgerLock(async () => {
    const l = await readLedger();
    const r = l.reservations.find((r) => r.id === reservationId);
    if (!r) {
      if (billingState === 'submitting') throw new Error('任务预占已失效，未提交到厂商，请重新报价');
      return;
    }
    if (submission?.taskId) {
      r.taskId = submission.taskId;
      r.submitState = submission.submitState;
    }
    // 已确认发生的费用不能被迟到的状态回退为可释放。
    if (r.billingState !== 'spent') r.billingState = billingState;
    else if (!submission?.taskId) return;
    await writeJSON(LEDGER, l);
  });
}

/** 明确失败持久化后再释放；中间重启仍可完成释放。 */
export async function failReservation(reservationId) {
  await markReservation(reservationId, 'unspent');
  return reconcileReservations();
}

/** 清理不依赖 gen 存在：仅新账本明确未提交的孤儿可释放，旧记录和未知提交保留。 */
export function reconcileReservations(activeIds = null, candidates = null) {
  return withLedgerLock(async () => {
    const l = await readLedger();
    const keep = [];
    for (const r of l.reservations) {
      if (l.entries.some((e) => e.reservationId === r.id)) continue;
      if (r.billingState === 'spent') {
        l.entries.push({
          ts: new Date().toISOString(), day: r.day, reservationId: r.id, projectId: r.projectId,
          ...(r.kind === 'part' ? { partId: r.targetId } : ['shot', 'frame'].includes(r.kind) ? { shotId: r.targetId } : { targetId: r.targetId }),
          kind: ['cast', 'scene'].includes(r.kind) ? 'image' : ['shot', 'part'].includes(r.kind) ? 'video' : r.kind,
          providerId: r.providerId, modelId: r.modelId, amount: r.amount, rawAmount: r.rawAmount, unit: r.unit,
        });
      } else if (r.billingState !== 'unspent' && !(r.billingState === 'reserved' && activeIds && !activeIds.has(r.id) && (!candidates || candidates.has(r.id)))) {
        keep.push(r);
      }
    }
    l.reservations = keep;
    await writeJSON(LEDGER, l);
  });
}
