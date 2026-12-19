import { HugeiconsIcon } from '@hugeicons/react'
import { Alert02Icon, ArrowRight02Icon, Download04Icon, Upload04Icon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState } from 'react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, fileUrl, upload, type Part, type Person, type Project, type Shot } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import { go } from '@/lib/nav'
import { cn } from '@/lib/utils'
import { DemoBanner } from '@/components/QuickConnect'
import type { Ctx } from '../Workspace'
import { JobView } from './JobView'
import { estimate } from './ShotsView'

type Track = (p: Promise<unknown>) => void
const latest = (x: Part) => x.versions.find((v) => v.id === x.selectedVersion) ?? x.versions.at(-1)

/**
 * 一键复刻（默认页）：左边原片，右边新视频。
 * 想换什么就写什么，不写就照原片拍；点一下按钮，生成完自动合成成片。镜头、首帧这些都在“高级调整”里。
 */
export function SimpleView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const pending = useRef(new Set<Promise<unknown>>())
  const track: Track = (p) => {
    pending.current.add(p)
    p.finally(() => pending.current.delete(p))
  }
  const busyJob = project.job?.status === 'running' && project.job.type !== 'compose'
  const failedJob = project.job?.status === 'failed' && project.job.type !== 'compose'
  return (
    <>
      {project.mode === 'remake' ? <SourcePanel project={project} /> : <ScriptPanel project={project} />}
      {busyJob || failedJob ? <JobView ctx={ctx} /> : <RemakePanel ctx={ctx} track={track} pending={pending} />}
    </>
  )
}

function SourcePanel({ project }: { project: Project }) {
  const r = project.report
  return (
    <section className="panel flex min-h-fit flex-col p-5 max-[1100px]:mb-3 max-[1100px]:min-h-fit max-[1100px]:shrink-0">
      <div className="flex items-baseline justify-between">
        <h2 className="text-lg font-semibold">原片</h2>
        {project.source?.duration ? <span className="tnum text-[13px] text-black/45">{Math.round(project.source.duration)} 秒</span> : null}
      </div>
      <div className="relative mt-3 min-h-0 flex-1 max-[1100px]:h-[clamp(180px,34vw,300px)] max-[1100px]:flex-none">
        {project.source?.file ? (
          <video src={fileUrl(project.id, project.source.file)} poster={fileUrl(project.id, project.shots[0]?.keyframe)} controls playsInline preload="metadata" className="absolute inset-0 h-full w-full rounded-[22px] object-contain max-[1100px]:static max-[1100px]:block" />
        ) : (
          <div className="text-sm text-black/40">原片还没传上来</div>
        )}
      </div>
      {r && (
        <div className="mt-4 rounded-[18px] bg-black/[0.035] px-4 py-3 text-[13px] leading-relaxed">
          <div className="font-medium">为什么会火</div>
          <p className="mt-1 line-clamp-3 text-black/60">{[r.hook, ...(r.whyViral || []).slice(0, 2)].filter(Boolean).map((t) => t.replace(/[。；;，,\s]+$/, '')).join('；')}</p>
          <button type="button" className="mt-1.5 text-[#1f6fd1] underline-offset-2 hover:underline" onClick={() => go(`/p/${project.id}/report`)}>
            看完整拆解
          </button>
        </div>
      )}
    </section>
  )
}

/** 原创项目没有原片：左边显示想法和分镜 */
function ScriptPanel({ project }: { project: Project }) {
  return (
    <section className="panel min-h-0 overflow-auto p-5">
      <h2 className="text-lg font-semibold">剧本</h2>
      {project.idea && <p className="mt-2 rounded-[18px] bg-black/[0.035] px-4 py-3 text-[13px] leading-relaxed text-black/70">{project.idea}</p>}
      <ol className="mt-4 grid gap-2.5">
        {project.shots.map((s) => (
          <li key={s.id} className="grid grid-cols-[22px_minmax(0,1fr)] gap-2 text-[13px] leading-relaxed">
            <span className="font-semibold text-black/40">{s.index + 1}</span>
            <span>
              {s.action}
              {s.dialogue && <span className="text-black/50"> “{s.dialogue}”</span>}
            </span>
          </li>
        ))}
      </ol>
    </section>
  )
}

function RemakePanel({ ctx, track, pending }: { ctx: Ctx; track: Track; pending: React.MutableRefObject<Set<Promise<unknown>>> }) {
  const { project } = ctx
  const remake = project.mode === 'remake'
  const parts = project.parts
  const running = parts.some((x) => x.status === 'running')
  const composing = project.job?.type === 'compose' && project.job.status === 'running'
  const failed = parts.find((x) => x.status === 'failed')
  const anyVersion = parts.some((x) => x.versions.length)
  const allDone = parts.length > 0 && parts.every((x) => x.status === 'done')
  const newest = Math.max(0, ...parts.flatMap((x) => x.versions.map((v) => Date.parse(v.createdAt))))
  const finalFresh = !!project.final && allDone && Date.parse(project.final.createdAt) >= newest
  const todo = parts.filter((x) => x.status === 'idle' || x.status === 'failed')
  const resumableFailed = parts.filter((x) => x.status === 'failed' && !!x.gen?.taskId && x.gen?.submitState !== 'remote_failed')
  const unknownFailed = parts.filter((x) => x.status === 'failed' && !x.gen?.taskId && x.gen?.submitState === 'unknown')
  const targets = todo.length ? todo : parts
  const seconds = targets.reduce((n, x) => n + (x.genSeconds || 0), 0)
  const est = estimate(project, seconds)
  const label = running ? '生成中…' : resumableFailed.length ? '接着查结果' : !anyVersion ? (remake ? '一键复刻' : '一键生成') : todo.length ? '继续生成' : '重新生成'
  const dialogue = project.shots.filter((s) => s.dialogue?.trim() || s.transcript?.trim())
  // 次要人物（路人、只露手的）先收起来，新手一般不用换
  const [showMinor, setShowMinor] = useState(false)
  const count = (id: string) => project.shots.filter((s) => s.castIds.includes(id)).length
  const ranked = [...project.cast].sort((a, b) => count(b.id) - count(a.id))
  const isMinor = (c: Person) => {
    const changed = remake ? c.look !== c.originalLook || !!c.image : false
    if (changed || !remake) return false
    if (/路人|行人|背景|群众|围观|人群|只露|手部/.test(c.label + c.originalLook)) return true
    return count(c.id) < 2 && ranked.indexOf(c) >= 2
  }
  const mainCast = project.cast.filter((c) => !isMinor(c))
  const minorCast = project.cast.filter(isMinor)

  const start = async () => {
    await Promise.all([...pending.current])
    if (resumableFailed.length) {
      for (const x of resumableFailed) {
        await attempt(() => api.resumePart(project.id, x.id))
      }
      toast.success('已继续查询上次提交的任务')
      ctx.refresh()
      return
    }
    if (!project.video) {
      toast.error('还没选出视频的模型，先去“模型设置”里选一个')
      go('/settings')
      return
    }
    if (unknownFailed.length) {
      const ok = window.confirm('上次提交结果未知，厂商侧可能已在生成并扣费。请先到厂商控制台确认；确定要另开一次新的付费生成吗？')
      if (!ok) return
      ctx.askQuote({ parts: targets.map((x) => x.id), forceResubmit: true })
      return
    }
    if (project.output.genMode !== 'whole') {
      const whole = await attempt(() => api.patchProject(project.id, { output: { genMode: 'whole' } }))
      if (whole) {
        ctx.apply(whole)
        const next = whole.parts.filter((x) => x.status === 'idle' || x.status === 'failed')
        ctx.askQuote({ parts: (next.length ? next : whole.parts).map((x) => x.id) })
        return
      }
    }
    ctx.askQuote({ parts: targets.map((x) => x.id) })
  }

  return (
    <section className="panel grid min-h-fit min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-5 p-5 max-[1100px]:block max-[1100px]:h-auto max-[1100px]:overflow-visible">
      <div className="flex min-h-0 min-w-0 flex-col max-[1100px]:min-h-[300px]">
        <h2 className="text-lg font-semibold">{remake ? '复刻出来的' : '生成出来的'}</h2>
        <div className="mt-3 flex min-h-[240px] h-[min(560px,calc(100dvh-260px))] w-full min-w-0 max-w-full items-center justify-center overflow-hidden rounded-[22px] bg-black/5">
          <Result ctx={ctx} running={running} composing={composing} failed={failed} finalFresh={finalFresh} allDone={allDone} />
        </div>
        {!running && !composing && <Versions ctx={ctx} />}
        {finalFresh && project.final && (
          <div className="mt-3 flex flex-col gap-2">
            <GlassButton size="lg" material="tinted" className="bg-ink text-white" icon={<HugeiconsIcon icon={Download04Icon} />} iconPosition="start" asChild>
              <a href={fileUrl(project.id, project.final.file)} download={`${project.title}.mp4`}>
                下载成片
              </a>
            </GlassButton>
            <span className="text-center text-[12px] leading-relaxed text-black/45">
              已加字幕{project.final.audioNote ? ` · ${project.final.audioNote}` : project.final.originalAudio ? '，用的是原片声音（配乐发布前确认版权）' : ''}
              <br />
              {parts.length === 1 && parts[0].versions.length > 1 ? '每次出来都不一样，几版之间点上面切换，挑满意的下载' : '不满意？点“重新生成”再出一版，或者改右边的字再生成'}
            </span>
          </div>
        )}
        {allDone && !finalFresh && !composing && (
          <GlassButton
            size="lg"
            material="tinted"
            className="mt-3 bg-ink text-white"
            onClick={async () => {
              await attempt(() => api.compose(project.id, true, false))
              ctx.refresh()
            }}
          >
            合成成片（加字幕）
          </GlassButton>
        )}
      </div>

      <div className="flex min-h-0 min-w-0 flex-col max-[1100px]:mt-5">
        <fieldset disabled={running || composing} className="m-0 min-h-0 min-w-0 flex-1 overflow-auto border-0 p-0 pr-1 disabled:opacity-60">
          {!!project.mockSlots?.length && (
            <div className="mb-4">
              <DemoBanner slots={project.mockSlots} compact />
            </div>
          )}
          <h2 className="text-lg font-semibold">{remake ? '要换什么？' : '要改什么？'}</h2>
          <p className="mt-1 text-[13px] text-black/55">
            {running || composing ? '正在生成，先别改。好了以后想改再改，改完点“重新生成”。' : remake ? '想换哪个就在它后面写换成什么，空着的照原片拍。写完直接点下面的按钮。' : '人物和场景是按你的想法写的，想改就直接改。'}
            {!running && !composing && '（修改人物或场景后会联网调用文字模型自动改写描述，按厂商计费且未纳入生成预算）'}
          </p>

          {project.cast.length > 0 && (
            <Group title="人物">
              {mainCast.map((c) => (
                <PersonRow key={c.id} ctx={ctx} kind="cast" item={c} track={track} />
              ))}
              {minorCast.length > 0 &&
                (showMinor ? (
                  minorCast.map((c) => <PersonRow key={c.id} ctx={ctx} kind="cast" item={c} track={track} />)
                ) : (
                  <button type="button" className="rounded-[18px] border border-dashed border-black/12 px-4 py-2.5 text-left text-[13px] text-black/55 hover:bg-white/60" onClick={() => setShowMinor(true)}>
                    还有 {minorCast.length} 个次要人物（{minorCast.map((c) => c.label).join('、')}），一般不用换，点开看看
                  </button>
                ))}
            </Group>
          )}
          {project.scenes.length > 0 && <Group title="场景">{project.scenes.map((s) => <PersonRow key={s.id} ctx={ctx} kind="scenes" item={s} track={track} />)}</Group>}
          {dialogue.length > 0 && (
            <Group title="台词">
              {dialogue.map((s, k) => (
                <LineRow key={s.id} ctx={ctx} shot={s} no={k + 1} track={track} />
              ))}
            </Group>
          )}
          <StyleRow ctx={ctx} track={track} />
        </fieldset>

        <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-black/6 pt-4">
          <GlassButton size="lg" material="tinted" className="bg-ink text-white" disabled={running || composing || !parts.length} onClick={start}>
            {label}
            {est && !running && <span className="ml-1 font-normal opacity-70">· {est}</span>}
          </GlassButton>
          <span className="min-w-0 flex-1 text-[12px] leading-snug text-black/50">
            {ctx.quoting ? (
              '正在准备…换过人物的会先改写描述，可能要十几秒'
            ) : project.adapting ? (
              '正在按你写的改描述…'
            ) : project.video ? (
              <>
                出一条约 {seconds} 秒的视频，图片/视频生成前会报价确认（文字改写按厂商计费）。
                <br />
                <button type="button" className="text-black/45 underline-offset-2 hover:text-ink hover:underline" onClick={() => go('/settings')}>
                  用的是 {project.video.provider}
                  <HugeiconsIcon icon={ArrowRight02Icon} size={11} className="ml-0.5 inline" />
                </button>
              </>
            ) : (
              '还没接出视频的模型'
            )}
          </span>
        </div>
      </div>
    </section>
  )
}

/**
 * 出过好几版时在成片下面切换：视频模型每次出来都不一样，让客户挑满意的那版。
 * 只在整条是一段时出现（分了好几段的去“高级调整”里按段挑）；点一下就用那版重新合成（本机合成，不花钱）。
 */
function Versions({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const [busy, setBusy] = useState(false)
  if (project.parts.length !== 1) return null
  const part = project.parts[0]
  const done = part.versions.filter((v) => v.file)
  if (done.length < 2) return null
  // 版本多了只列最近 4 版，编号照旧
  const shown = done.map((v, i) => ({ v, n: i + 1 })).slice(-4)
  const cur = latest(part)?.id ?? null
  return (
    <div className="mt-3 flex items-center justify-center gap-2">
      <GlassTabs
        aria-label="选哪一版"
        size="sm"
        value={cur}
        options={shown.map(({ v, n }) => ({ value: v.id, label: `第 ${n} 版` }))}
        onValueChange={async (id) => {
          if (busy || id === cur) return
          setBusy(true)
          try {
            const ok = await attempt(() => api.patchPart(project.id, part.id, { selectedVersion: id }))
            if (ok) await attempt(() => api.compose(project.id, true, false))
            ctx.refresh()
          } finally {
            setBusy(false)
          }
        }}
      />
    </div>
  )
}

function Result({ ctx, running, composing, failed, finalFresh, allDone }: { ctx: Ctx; running: boolean; composing: boolean; failed?: Part; finalFresh: boolean; allDone: boolean }) {
  const { project } = ctx
  const parts = project.parts
  const poster = fileUrl(project.id, project.shots[0]?.keyframe)
  const overlay = (text: string, tone = 'bg-black/55') => (
    <div className="relative h-full w-full">
      {poster && <img src={poster} alt="" className="absolute inset-0 h-full w-full object-cover opacity-35 blur-[2px]" />}
      <div className="absolute inset-0 grid place-items-center p-6 text-center">
        <span className={cn('rounded-[18px] px-4 py-3 text-[13px] leading-relaxed whitespace-pre-line text-white', tone)}>{text}</span>
      </div>
    </div>
  )
  if (running) return <Waiting project={project} poster={poster} />
  if (composing) return overlay('正在合成成片，加字幕…')
  if (finalFresh && project.final) {
    const v = parts.length === 1 ? latest(parts[0]) : undefined
    return <video src={fileUrl(project.id, project.final.file)} poster={fileUrl(project.id, v?.thumb ?? undefined)} controls playsInline className="h-full w-full object-contain" />
  }
  if (allDone && parts.length === 1) {
    const v = latest(parts[0])
    return <video src={fileUrl(project.id, v?.file)} poster={fileUrl(project.id, v?.thumb ?? undefined)} controls playsInline className="h-full w-full object-contain" />
  }
  if (failed) {
    return (
      <div className="grid h-full place-items-center p-5 text-center">
        <div className="grid justify-items-center gap-3">
          <HugeiconsIcon icon={Alert02Icon} className="text-bad" />
          <p className="text-[13px] leading-relaxed text-bad">{failed.gen?.error || '生成失败'}</p>
          {failed.gen?.taskId && failed.gen?.submitState !== 'remote_failed' && (
            <div className="flex flex-wrap justify-center gap-2">
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-white"
                onClick={async () => {
                  await attempt(() => api.resumePart(project.id, failed.id), '已继续查询当前任务')
                  ctx.refresh()
                }}
              >
                接着查（仅查询当前任务）
              </GlassButton>
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-black/[0.05]"
                onClick={() => {
                  if (!window.confirm('上次任务可能仍在厂商侧运行并计费。确定放弃继续查询，另开一次新的付费生成吗？')) return
                  ctx.askQuote({ parts: [failed.id], forceResubmit: true })
                }}
              >
                另开新任务
              </GlassButton>
            </div>
          )}
        </div>
      </div>
    )
  }
  if (project.job?.type === 'compose' && project.job.status === 'failed') return overlay(`合成没成功：${project.job.error || '出错了'}`, 'bg-bad/80')
  const steps = project.mode === 'remake' ? ['在右边写要换成什么，不写的照原片拍', '点下面的“一键复刻”，确认价格', '等几分钟，成片出现在这里，点下载'] : ['右边的人物、场景想改就改', '点下面的“一键生成”，确认价格', '等几分钟，成片出现在这里，点下载']
  return (
    <div className="grid h-full place-items-center rounded-[22px] border border-dashed border-black/15 p-6">
      <ol className="grid gap-4 text-[13px] leading-relaxed text-black/60">
        {steps.map((t, i) => (
          <li key={t} className="grid grid-cols-[24px_minmax(0,1fr)] items-start gap-2.5">
            <span className="grid size-6 place-items-center rounded-full bg-ink text-[12px] font-semibold text-white">{i + 1}</span>
            <span className="pt-0.5">{t}</span>
          </li>
        ))}
      </ol>
    </div>
  )
}

/** 生成中：已经等了多久 + 估算进度（一般 2–5 分钟） */
function Waiting({ project, poster }: { project: Project; poster?: string }) {
  const parts = project.parts
  const cur = parts.find((x) => x.status === 'running')
  const done = parts.filter((x) => x.status === 'done').length
  const since = Math.min(...parts.filter((x) => x.status === 'running').map((x) => Date.parse(x.gen?.queuedAt || x.gen?.startedAt || '') || Date.now()))
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [])
  const sec = Math.max(0, Math.round((now - since) / 1000))
  const expect = 240 * Math.max(1, parts.length - done)
  const pct = Math.min(95, Math.round((sec / expect) * 100))
  return (
    <div className="relative h-full w-full">
      {poster && <img src={poster} alt="" className="absolute inset-0 h-full w-full object-cover opacity-30 blur-[2px]" />}
      <div className="absolute inset-0 grid place-items-center p-6">
        <div className="w-full max-w-[220px] rounded-[18px] bg-black/60 px-4 py-4 text-center text-white">
          <div className="text-[14px] font-medium">{cur?.gen?.message || '正在生成'}</div>
          {parts.length > 1 && <div className="mt-0.5 text-[12px] text-white/70">{done}/{parts.length} 段好了</div>}
          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/20">
            <div className="h-full rounded-full bg-white transition-[width] duration-1000" style={{ width: `${pct}%` }} />
          </div>
          <div className="tnum mt-2 text-[12px] text-white/75">
            已等 {Math.floor(sec / 60)} 分 {sec % 60} 秒 · 一般 2–5 分钟
          </div>
          <div className="mt-1 text-[11px] text-white/55">可以先去做别的，关掉页面也会接着生成</div>
        </div>
      </div>
    </div>
  )
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-5">
      <h3 className="mb-2 text-[13px] font-semibold text-black/60">{title}</h3>
      <div className="grid gap-2">{children}</div>
    </div>
  )
}

/** 一个人物或场景：左边原片的样子，右边写换成什么（空着就不换） */
function PersonRow({ ctx, kind, item, track }: { ctx: Ctx; kind: 'cast' | 'scenes'; item: Person; track: Track }) {
  const { project } = ctx
  const remake = project.mode === 'remake'
  const isCast = kind === 'cast'
  const shown = remake && item.look === item.originalLook ? '' : item.look
  const [look, setLook] = useState(shown)
  useEffect(() => setLook(shown), [shown])
  const file = useRef<HTMLInputElement>(null)
  const save = () => {
    if (look === shown) return
    const p = attempt(() => api.patchPerson(project.id, kind, item.id, { look })).then((r) => r && ctx.apply(r))
    track(p)
  }
  const thumb = item.image || item.originalImage
  return (
    <div className="grid grid-cols-[44px_minmax(0,1fr)_auto] items-start gap-3 rounded-[18px] bg-white/80 p-2.5">
      {thumb ? <img src={fileUrl(project.id, thumb)} alt="" className={cn('aspect-[3/4] w-full rounded-[10px] object-cover', !item.image && 'opacity-80')} /> : <span className="grid aspect-[3/4] w-full place-items-center rounded-[10px] bg-black/5 text-[15px] font-medium text-black/35">{(item.name || item.label).slice(0, 1)}</span>}
      <div className="grid min-w-0 gap-1.5">
        <div className="truncate text-[12px] text-black/50">
          {remake ? (
            <>
              原片：<span className="text-black/70">{item.label}</span>
              {item.originalLook && <span>（{item.originalLook}）</span>}
            </>
          ) : (
            item.name || item.label
          )}
        </div>
        <textarea
          rows={1}
          className="textarea min-h-[66px] text-[14px] [field-sizing:content]"
          value={look}
          onChange={(e) => setLook(e.target.value)}
          onBlur={save}
          aria-label={`${item.label}换成什么`}
          placeholder={remake ? (isCast ? '换成谁？比如 男大学生，寸头，卫衣' : '换成哪里？比如 雨夜的大学校园') : isCast ? '这个人的样子' : '这个场景的样子'}
        />
      </div>
      {isCast ? (
        <>
          <GlassButton size="sm" material="tinted" className="mt-6 bg-white" icon={<HugeiconsIcon icon={Upload04Icon} />} iconPosition="start" onClick={() => file.current?.click()}>
            {item.image ? '换照片' : '传照片'}
          </GlassButton>
          <input
            ref={file}
            type="file"
            accept="image/png,image/jpeg,image/webp"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0]
              e.target.value = ''
              if (!f) return
              try {
                ctx.apply(await upload<Project>(`/api/projects/${project.id}/cast/${item.id}/image`, f, 'PUT'))
                toast.success('照片传好了，生成时人会照着这张')
              } catch (err) {
                toast.error((err as Error).message)
              }
            }}
          />
        </>
      ) : (
        <span />
      )}
    </div>
  )
}

/** 一句台词：空着就是原片这句 */
function LineRow({ ctx, shot, no, track }: { ctx: Ctx; shot: Shot; no: number; track: Track }) {
  const { project } = ctx
  const [text, setText] = useState(shot.dialogue)
  useEffect(() => setText(shot.dialogue), [shot.dialogue])
  return (
    <label className="grid grid-cols-[44px_minmax(0,1fr)] items-center gap-3 rounded-[18px] bg-white/80 p-2.5">
      <span className="text-center text-[12px] text-black/45">第 {no} 句</span>
      <input
        className="h-11 rounded-full border border-black/8 bg-black/[0.03] px-4 text-[14px] outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]"
        value={text}
        placeholder={shot.transcript ? `原片：${shot.transcript}` : '没有台词就空着'}
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (text === shot.dialogue) return
          track(attempt(() => api.patchShot(project.id, shot.id, { dialogue: text })).then((r) => r && ctx.apply(r)))
        }}
      />
    </label>
  )
}

function StyleRow({ ctx, track }: { ctx: Ctx; track: Track }) {
  const { project } = ctx
  const [text, setText] = useState(project.output.style || '')
  useEffect(() => setText(project.output.style || ''), [project.output.style])
  return (
    <Group title="风格（可选）">
      <input
        className="h-11 rounded-full border border-black/8 bg-white/80 px-4 text-[14px] outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]"
        value={text}
        placeholder="比如 日系清新、电影感、暖色调；不写就照原片"
        onChange={(e) => setText(e.target.value)}
        onBlur={() => {
          if (text === (project.output.style || '')) return
          track(attempt(() => api.patchProject(project.id, { output: { style: text } })).then((r) => r && ctx.apply(r)))
        }}
      />
    </Group>
  )
}
