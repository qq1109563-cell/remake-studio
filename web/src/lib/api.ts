// 和本地服务通信。所有接口出错都抛 Error(中文说明)。

export type ShotStatus = 'done' | 'running' | 'failed' | 'idle'

export type Version = { id: string; file: string; thumb: string | null; createdAt: string; seconds?: number; cost?: number; unit?: string }

export type Shot = {
  id: string
  index: number
  start: number
  end: number
  duration: number
  clip: string | null
  keyframe: string | null
  transcript: string
  shotSize: string
  camera: string
  action: string
  emotion: string
  lighting: string
  onScreenText: string
  purpose: string
  dialogue: string
  sceneId: string | null
  castIds: string[]
  promptOverride: string | null
  versions: Version[]
  selectedVersion: string | null
  gen: { status: 'idle' | 'queued' | 'submitting' | 'running' | 'failed'; submitState?: 'not_submitted' | 'submitted' | 'unknown' | 'running_unknown' | 'remote_failed'; error?: string; taskId?: string; seconds?: number; message?: string }
  status: ShotStatus
  genSeconds: number | null
  prompt: string
  refs: { video: boolean; images: string[]; firstFrame?: boolean; frameReady?: boolean }
  frame?: { file: string; createdAt: string; manual?: boolean } | null
  /** 首帧模式下首帧的状态：none 没画 / ready 能直接用 / stale 描述改过了，出视频时会重画 */
  frameState?: 'none' | 'ready' | 'stale'
  frameJob?: { status: 'queued' | 'running' | 'failed'; error?: string } | null
  analysis?: { error?: string } | null
}

/** 一体化：几个镜头一次生成的一段（短视频通常整条就是一段） */
export type Part = {
  id: string
  index: number
  shotIds: string[]
  start: number
  end: number
  duration: number
  versions: Version[]
  selectedVersion: string | null
  gen: { status: 'idle' | 'queued' | 'submitting' | 'running' | 'failed'; submitState?: 'not_submitted' | 'submitted' | 'unknown' | 'running_unknown' | 'remote_failed'; error?: string; taskId?: string; seconds?: number; message?: string | null; queuedAt?: string; startedAt?: string } | null
  promptOverride: string | null
  status: ShotStatus
  genSeconds: number | null
  prompt: string
  refs: { video: boolean; images: string[]; firstFrame?: boolean }
}

export type Person = {
  id: string
  label: string
  originalLook: string
  name: string
  look: string
  image: string | null
  originalImage: string | null
  imageJob?: { status: 'running' | 'failed'; error?: string } | null
}

export type ChatMsg = {
  id: string
  role: 'user' | 'assistant'
  text: string
  edits?: { target: string; id: string | null; field: string; value: unknown; from: unknown; label: string }[]
  applied?: boolean
  dismissed?: boolean
  error?: boolean
}

export type Job = { type: string; status: 'running' | 'done' | 'failed'; step?: string; progress?: number; message?: string; error?: string | null }

export type Project = {
  id: string
  mode: 'remake' | 'original'
  title: string
  idea: string | null
  createdAt: string
  updatedAt: string
  source: { file: string; name: string; duration?: number; width?: number; height?: number; ratio?: string } | null
  output: { ratio: string; resolution: string; useOriginalMotion: boolean; targetSeconds: number; style: string; genMode?: 'whole' | 'shots' }
  report: { summary: string; hook: string; structure: string[]; whyViral: string[]; remakeTips: string[]; brands?: { name: string; shots: number[] }[] } | null
  cast: Person[]
  scenes: Person[]
  shots: Shot[]
  final: { file: string; srt: string | null; duration: number; createdAt: string; originalAudio?: boolean; generatedHasAudio?: boolean; audioNote?: string } | null
  chat: ChatMsg[]
  canUndo: boolean
  job: Job | null
  missing: number[]
  /** 合成前还缺什么；空字符串表示可以合成 */
  missingText: string
  /** 还在用模拟模型的步骤（演示模式） */
  mockSlots?: string[]
  genMode: 'whole' | 'shots'
  parts: Part[]
  warnings?: string[]
  /** 换人换景后正在改写镜头描述 */
  adapting?: { count: number; at: string } | null
  adaptError?: string | null
  video: { provider: string; providerType: string; model: string; price: number; priceUnit: string; caps: Caps; motionRef: boolean } | null
  image: { provider: string; providerType: string; model: string; price: number; priceUnit: string } | null
}

export type Caps = { minDuration: number; maxDuration: number; maxImageRefs: number; maxVideoRefs: number; firstFrame: boolean; refMode?: 'refs' | 'firstFrame' }

export type ProjectSummary = {
  id: string
  title: string
  mode: 'remake' | 'original'
  createdAt: string
  updatedAt: string
  shots: number
  done: number
  cover: string | null
  job: Job | null
  hasFinal: boolean
  stage?: 'analyzing' | 'failed' | 'ready' | 'generating' | 'composing' | 'final'
}

export type QuoteItem = { standalone?: boolean; kind: 'shot' | 'part' | 'frame' | 'cast' | 'scene'; shotIds?: string[]; id: string; label: string; sub?: string; seconds?: number; amount: number; unit: string; live: boolean; unpriced?: boolean }
export type Quote = {
  quoteId: string
  items: QuoteItem[]
  totals: Record<string, number>
  budget: { limit: number; unit: string; spent: number; over: boolean }
  model: { provider: string; model: string; motion: boolean } | null
  /** 花钱前的提醒：没换掉的原片人物、原片里的品牌商标 */
  warnings?: string[]
  unpriced: boolean
}

export type ModelDef = {
  id: string
  label: string
  kinds: string[]
  price: number
  /** 参考视频每秒的单价（MiniMax H3 这类连输入视频也收费的） */
  refPrice?: number
  priceUnit: string
  caps?: Caps
}
export type ProviderDef = { id: string; type: string; name: string; config: Record<string, string>; models: ModelDef[] }
export type FieldDef = { key: string; label: string; secret?: boolean; default?: string; placeholder?: string; hint?: string; multiline?: boolean; options?: { value: string; label: string }[] }
export type Settings = {
  providers: ProviderDef[]
  slots: Record<string, { provider: string; model: string }>
  budget: { dailyLimit: number; unit: string }
  defaults: { ratio: string; resolution: string; useOriginalMotion: boolean; sceneThreshold: number }
  concurrency: { video: number; vision: number }
  slotDefs: { key: string; label: string; hint: string }[]
  providerTypes: Record<string, { label: string; desc: string; kinds: string[]; fields: FieldDef[]; starter?: Partial<ModelDef>[]; presets?: { name: string; config: Record<string, string>; models: Partial<ModelDef>[] }[] }>
  priceUnits: Record<string, string>
  quick?: Record<string, { help: string; url: string }>
  mockSlots?: string[]
}

export type Status = { tools: { ffmpeg: string | null; ffprobe: string | null; font: string | null }; spentToday: number; budget: { dailyLimit: number; unit: string } }

async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  let data: unknown
  try {
    data = await res.json()
  } catch {
    throw new Error(res.ok ? '服务返回的内容看不懂' : `服务出错（${res.status}）`)
  }
  if (!res.ok) throw new Error((data as { error?: string }).error || `服务出错（${res.status}）`)
  return data as T
}

export const api = {
  status: () => call<Status>('GET', '/api/status'),
  projects: () => call<ProjectSummary[]>('GET', '/api/projects'),
  project: (id: string) => call<Project>('GET', `/api/projects/${id}`),
  createOriginal: (b: { idea: string; targetSeconds: number; ratio: string; style: string }) => call<{ id: string }>('POST', '/api/projects', { mode: 'original', ...b }),
  patchProject: (id: string, b: object) => call<Project>('PATCH', `/api/projects/${id}`, b),
  deleteProject: (id: string) => call<{ ok: true }>('DELETE', `/api/projects/${id}`),
  retry: (id: string) => call<{ ok: true }>('POST', `/api/projects/${id}/retry`),
  patchShot: (id: string, sid: string, b: Partial<Shot>) => call<Project>('PATCH', `/api/projects/${id}/shots/${sid}`, b),
  addPerson: (id: string, kind: 'cast' | 'scenes', b: object) => call<Project>('POST', `/api/projects/${id}/${kind}`, b),
  patchPerson: (id: string, kind: 'cast' | 'scenes', pid: string, b: object) => call<Project>('PATCH', `/api/projects/${id}/${kind}/${pid}`, b),
  deletePerson: (id: string, kind: 'cast' | 'scenes', pid: string) => call<Project>('DELETE', `/api/projects/${id}/${kind}/${pid}`),
  deleteFrame: (id: string, sid: string) => call<Project>('DELETE', `/api/projects/${id}/shots/${sid}/frame`),
  quote: (id: string, b: { shots?: string[]; parts?: string[]; cast?: string[]; scenes?: string[]; frames?: string[]; forceResubmit?: boolean }) => call<Quote>('POST', `/api/projects/${id}/quote`, b),
  generate: (id: string, quoteId: string, autoCompose = false) => call<{ queued: number; images: number; frames?: number }>('POST', `/api/projects/${id}/generate`, { quoteId, autoCompose }),
  resumeShot: (id: string, sid: string) => call<{ ok: true }>('POST', `/api/projects/${id}/shots/${sid}/resume`),
  patchPart: (id: string, pid: string, b: { promptOverride?: string | null; selectedVersion?: string }) => call<Project>('PATCH', `/api/projects/${id}/parts/${pid}`, b),
  resumePart: (id: string, pid: string) => call<{ ok: true }>('POST', `/api/projects/${id}/parts/${pid}/resume`),
  compose: (id: string, subtitles: boolean, originalAudio = false, forceOriginalAudio = false) => call<{ ok: true }>('POST', `/api/projects/${id}/compose`, { subtitles, originalAudio, forceOriginalAudio }),
  ask: (id: string, message: string) => call<Project>('POST', `/api/projects/${id}/assistant`, { message }),
  decide: (id: string, mid: string, decision: 'apply' | 'dismiss') => call<Project>('POST', `/api/projects/${id}/assistant/${mid}`, { decision }),
  adapt: (id: string) => call<Project>('POST', `/api/projects/${id}/adapt`),
  undo: (id: string) => call<Project>('POST', `/api/projects/${id}/undo`),
  settings: () => call<Settings>('GET', '/api/settings'),
  saveGeneral: (b: object) => call<Settings>('PUT', '/api/settings', b),
  saveProvider: (b: object) => call<{ id: string; settings: Settings }>('POST', '/api/providers', b),
  deleteProvider: (pid: string) => call<Settings>('DELETE', `/api/providers/${pid}`),
  quickConnect: (b: { type: string; config: Record<string, string>; use: string[] }) =>
    call<{ id: string; tests: { slot: string; model: string; ok: boolean; message: string }[]; settings: Settings }>('POST', '/api/providers/quick', b),
  testProvider: (pid: string, model: string, kind: string) => call<{ ok: boolean; message: string }>('POST', `/api/providers/${pid}/test`, { model, kind }),
  remoteModels: (pid: string) => call<{ models: { id: string; label: string }[] }>('GET', `/api/providers/${pid}/models`),
  jimengStatus: (pid: string) => call<{ installed: boolean; loggedIn: boolean; text: string; account?: Record<string, unknown> | null; credits?: Record<string, unknown> | null }>('GET', `/api/providers/${pid}/jimeng/status`),
  jimengLogin: (pid: string) => call<{ started: boolean; url?: string; text?: string; error?: string }>('POST', `/api/providers/${pid}/jimeng/login`),
  jimengLogout: (pid: string) => call<{ ok: boolean; text: string }>('POST', `/api/providers/${pid}/jimeng/logout`),
  jimengModels: (pid: string) => call<{ image: { id: string; label: string }[]; video: { id: string; label: string }[] }>('GET', `/api/providers/${pid}/jimeng/models`),
}

/** 上传文件（视频建项目 / 人物场景参考图），带进度 */
export function upload<T>(url: string, file: File, method: 'POST' | 'PUT', onProgress?: (p: number) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open(method, url)
    xhr.setRequestHeader('x-filename', encodeURIComponent(file.name))
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
    xhr.onload = () => {
      let data: { error?: string } = {}
      try {
        data = JSON.parse(xhr.responseText)
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data as T)
      else reject(new Error(data.error || `上传失败（${xhr.status}）`))
    }
    xhr.onerror = () => reject(new Error('上传失败：连不上本地服务'))
    xhr.send(file)
  })
}

export const fileUrl = (pid: string, rel: string | null | undefined) => (rel ? `/files/${pid}/${rel}` : undefined)

export const fmtTime = (sec: number) => {
  const m = Math.floor(sec / 60)
  const s = (sec - m * 60).toFixed(1).padStart(4, '0')
  return `${m}:${s}`
}

export const fmtMoney = (totals: Record<string, number>) =>
  Object.entries(totals)
    .map(([u, n]) => `${Number.isInteger(n) ? n : n.toFixed(2)} ${u}`)
    .join(' + ') || '0'
