import { HugeiconsIcon } from '@hugeicons/react'
import { Settings02Icon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { Assistant } from '@/components/Assistant'
import { QuoteDialog } from '@/components/QuoteDialog'
import { TopBar } from '@/components/TopBar'
import { api, fileUrl, type Project, type Quote } from '@/lib/api'
import { attempt, useProject } from '@/lib/hooks'
import { go } from '@/lib/nav'
import { CastView } from './workspace/CastView'
import { FinalView } from './workspace/FinalView'
import { JobView } from './workspace/JobView'
import { ReportView } from './workspace/ReportView'
import { ShotsView } from './workspace/ShotsView'
import { WholeView } from './workspace/WholeView'
import { SimpleView } from './workspace/SimpleView'

export type WorkspaceTab = 'simple' | 'report' | 'cast' | 'shots' | 'final'

export type Ctx = {
  project: Project
  apply: (p: Project) => void
  refresh: () => Promise<unknown>
  /** 正在报价（换过人物的会先改写描述，要十几秒） */
  quoting: boolean
  askQuote: (b: { shots?: string[]; parts?: string[]; cast?: string[]; scenes?: string[]; frames?: string[]; forceResubmit?: boolean }) => Promise<void>
}

export function Workspace({ id, tab }: { id: string; tab: WorkspaceTab }) {
  const { project, error, refresh, apply } = useProject(id)
  const [quote, setQuote] = useState<Quote | null>(null)
  const [sel, setSel] = useState<string | null>(null)
  const [quoting, setQuoting] = useState(false)

  if (!project) {
    return (
      <div className="grid h-dvh place-items-center text-sm text-black/50">
        {error ? (
          <div className="text-center">
            <p>{error}</p>
            <GlassButton className="mt-4" material="tinted" onClick={() => go('/')}>
              回到首页
            </GlassButton>
          </div>
        ) : (
          '正在打开…'
        )}
      </div>
    )
  }

  const ctx: Ctx = {
    project,
    apply,
    refresh,
    quoting,
    askQuote: async (b) => {
      if (quoting) return
      setQuoting(true)
      try {
        const q = await attempt(() => api.quote(project.id, b))
        if (q) setQuote(q)
      } finally {
        setQuoting(false)
      }
    },
  }
  const busyJob = project.job?.status === 'running' && project.job.type !== 'compose'
  const failedJob = project.job?.status === 'failed' && project.job.type !== 'compose'
  const whole = project.genMode === 'whole'
  const selected = project.shots.find((s) => s.id === sel) ?? project.shots[0]
  const partThumb = whole ? project.parts.map((x) => x.versions.find((v) => v.id === x.selectedVersion)?.thumb ?? x.versions.at(-1)?.thumb).find(Boolean) : null
  const ambient = partThumb || selected?.versions.find((v) => v.id === selected.selectedVersion)?.thumb || selected?.keyframe || project.cast.find((c) => c.image)?.image
  // 一体化按段算，按镜头生成按镜头算
  const units: { id: string; status: string; failedSafeRetry: boolean }[] = whole
    ? project.parts.map((x) => ({
        id: x.id,
        status: x.status,
        failedSafeRetry: x.status === 'failed' && ((!x.gen?.taskId && x.gen?.submitState !== 'unknown') || x.gen?.submitState === 'remote_failed'),
      }))
    : project.shots.map((s) => ({
        id: s.id,
        status: s.status,
        failedSafeRetry: s.status === 'failed' && ((!s.gen.taskId && s.gen.submitState !== 'unknown') || s.gen.submitState === 'remote_failed'),
      }))
  const unitName = whole ? '段' : '个镜头'
  const done = units.filter((u) => u.status === 'done').length
  const running = units.filter((u) => u.status === 'running').length
  const failed = units.filter((u) => u.status === 'failed').length
  const todo = units.filter((u) => u.status === 'idle' || u.failedSafeRetry)
  // 首帧模式：还没生成、也没有可用首帧的，可以先画首帧看看（一体化只要每段开头那一张）
  const frameShots = whole ? project.parts.filter((x) => x.status === 'idle').map((x) => project.shots.find((s) => s.id === x.shotIds[0])!).filter(Boolean) : project.shots.filter((s) => s.status === 'idle')
  const needFrames = project.video?.caps.refMode === 'firstFrame' ? frameShots.filter((s) => s.frameState !== 'ready' && !s.frameJob?.status?.match(/queued|running/)) : []
  const todoLabel = whole ? (project.parts.length === 1 ? '生成整条视频' : todo.length === project.parts.length ? `生成全部 ${todo.length} 段` : `生成剩下 ${todo.length} 段`) : `生成剩下 ${todo.length} 个镜头`

  const backdrop = (
    <div aria-hidden className="absolute inset-0 -z-10">
      {ambient ? (
        <img src={fileUrl(project.id, ambient)} alt="" className="h-full w-full scale-125 object-cover opacity-45 blur-[90px] saturate-150" />
      ) : (
        <div className="h-full w-full bg-[radial-gradient(60%_70%_at_20%_10%,#dbe8ff,transparent_70%),radial-gradient(50%_60%_at_85%_20%,#ffe6d2,transparent_70%)]" />
      )}
      <div className="absolute inset-0 bg-paper/55" />
    </div>
  )
  const title = `${project.title}（${project.mode === 'remake' ? '复刻' : '原创'}）`
  const settingsBtn = <GlassButton material="tinted" className="w-10 !px-0 bg-white" icon={<HugeiconsIcon icon={Settings02Icon} />} aria-label="模型设置" onClick={() => go('/settings')} />
  const quoteDialog = (
    <QuoteDialog
      project={project}
      quote={quote}
      autoCompose={tab === 'simple'}
      onClose={() => setQuote(null)}
      onDone={() => {
        setQuote(null)
        refresh()
      }}
    />
  )

  // 一键复刻（默认）：左边原片，右边新视频，没有镜头这些概念
  if (tab === 'simple') {
    return (
      <div className="relative isolate grid h-dvh grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
        {backdrop}
        <TopBar
          title={title}
          right={
            <>
              <GlassButton material="tinted" className="bg-white" onClick={() => go(`/p/${project.id}/shots`)}>
                高级调整
              </GlassButton>
              {settingsBtn}
            </>
          }
        />
        <main className="grid min-h-0 grid-cols-[minmax(320px,5fr)_minmax(0,8fr)] gap-3 px-3 pb-3 max-[1100px]:block max-[1100px]:overflow-auto">
          <SimpleView ctx={ctx} />
        </main>
        {quoteDialog}
      </div>
    )
  }

  return (
    <div className="relative isolate grid h-dvh grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden">
      {backdrop}

      <TopBar
        title={title}
        center={
          <GlassTabs
            aria-label="步骤"
            value={tab}
            onValueChange={(v) => go(`/p/${project.id}/${v}`)}
            options={[
              { value: 'report', label: project.mode === 'remake' ? '拆解报告' : '剧本' },
              { value: 'cast', label: '人物与场景' },
              { value: 'shots', label: whole ? '生成' : '镜头' },
              { value: 'final', label: '成片' },
            ]}
          />
        }
        right={
          <>
            <GlassButton material="tinted" className="bg-white" onClick={() => go(`/p/${project.id}`)}>
              回到一键复刻
            </GlassButton>
            {settingsBtn}
          </>
        }
      />

        <main className="grid min-h-0 grid-cols-[minmax(0,1fr)_minmax(280px,340px)] gap-3 px-3">
        {busyJob || failedJob ? (
          <JobView ctx={ctx} />
        ) : (
          <>
            {tab === 'report' && <ReportView ctx={ctx} />}
            {tab === 'cast' && <CastView ctx={ctx} />}
            {tab === 'shots' && (whole ? <WholeView ctx={ctx} /> : <ShotsView ctx={ctx} selected={selected?.id ?? null} onSelect={setSel} />)}
            {tab === 'final' && <FinalView ctx={ctx} />}
          </>
        )}
        <Assistant ctx={ctx} />
      </main>

      <footer className="flex h-16 items-center gap-4 px-5">
        {units.length > 1 && (
          <>
            <span className="text-sm">
              已生成 <b className="tnum">{done} / {units.length}</b> {unitName}
            </span>
            <div className="h-1.5 w-56 overflow-hidden rounded-full bg-black/8">
              <div className="h-full rounded-full bg-ok transition-[width]" style={{ width: `${(done / units.length) * 100}%` }} />
            </div>
          </>
        )}
        {units.length > 0 && (running > 0 || failed > 0 || (units.length === 1 && done === 1)) && (
          <span className="text-[13px] text-black/50">
            {units.length === 1
              ? running ? '整条视频生成中…' : failed ? '整条视频要重做' : '整条视频生成好了'
              : [running && `${running} ${unitName}生成中`, failed && `${failed} ${unitName}要重做`].filter(Boolean).join(' · ')}
          </span>
        )}
        {quoting ? (
          <span className="text-[13px] text-busy">正在报价…换过人物的镜头会先改写描述，可能要十几秒</span>
        ) : project.adapting ? (
          <span className="text-[13px] text-busy">正在按新人物、新场景改写 {project.adapting.count} 个镜头的描述…</span>
        ) : project.adaptError ? (
          <span className="flex items-center gap-2 text-[13px] text-bad">
            {project.adaptError}
            <button type="button" className="h-8 rounded-full bg-white px-3 text-ink hover:bg-black/[0.04]" onClick={() => attempt(async () => ctx.apply(await api.adapt(project.id)))}>
              再试一次
            </button>
          </span>
        ) : null}
        <div className="flex-1" />
        {needFrames.length > 0 && !busyJob && !failedJob && (
          <GlassButton size="lg" material="tinted" className="bg-white" onClick={() => ctx.askQuote({ frames: needFrames.map((s) => s.id) })}>
            先画 {needFrames.length} 张首帧
          </GlassButton>
        )}
        {todo.length > 0 && !busyJob && !failedJob && (
          <GlassButton size="lg" material="tinted" className="bg-white" onClick={() => ctx.askQuote(whole ? { parts: todo.map((u) => u.id) } : { shots: todo.map((u) => u.id) })}>
            {todoLabel}
          </GlassButton>
        )}
        <GlassButton size="lg" material="tinted" className="bg-ink text-white" disabled={!!project.missingText} onClick={() => go(`/p/${project.id}/final`)}>
          合成成片
        </GlassButton>
      </footer>

      {quoteDialog}
    </div>
  )
}
