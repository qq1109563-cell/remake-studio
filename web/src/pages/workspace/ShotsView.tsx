import { HugeiconsIcon } from '@hugeicons/react'
import { Alert02Icon, ArrowLeft01Icon, ArrowRight01Icon, PauseIcon, PlayIcon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState } from 'react'
import { GlassButton, GlassButtonGroup, GlassButtonGroupItem, GlassTabs } from '@/components/liquid-glass'
import { GlassInput } from '@/components/liquid-glass/glass-input'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import { api, fileUrl, fmtTime, upload, type Project, type Shot } from '@/lib/api'
import { toast } from '@/components/liquid-glass/glass-toast'
import { attempt } from '@/lib/hooks'
import { cn } from '@/lib/utils'
import type { Ctx } from '../Workspace'
import { ModeSwitch } from './ModeSwitch'

const SIZES = ['远景', '全景', '中景', '中近景', '近景', '特写']
const statusText = { done: '已生成', running: '生成中', failed: '要重做', idle: '待生成' }
const statusDot = { done: 'bg-ok', running: 'bg-busy', failed: 'bg-bad', idle: 'bg-black/20' }

export function estimate(project: Project, seconds: number | null) {
  const v = project.video
  if (!v || !seconds) return ''
  if (v.price > 0) {
    const n = v.priceUnit === 'second' ? v.price * seconds : v.priceUnit === 'minute' ? (v.price * seconds) / 60 : v.price
    return `约 ${Math.round(n * 100) / 100} 元`
  }
  if (v.providerType === 'jimeng') return '先报价'
  if (v.providerType === 'mock') return '不花钱'
  return ''
}

export function ShotsView({ ctx, selected, onSelect }: { ctx: Ctx; selected: string | null; onSelect: (id: string) => void }) {
  const { project } = ctx
  const shot = project.shots.find((s) => s.id === selected) ?? project.shots[0]
  if (!shot) return <section className="panel grid place-items-center text-sm text-black/50">还没有镜头</section>
  const i = shot.index
  return (
    <div className="grid min-h-0 grid-cols-[300px_minmax(0,1fr)] gap-3">
      <aside className="panel min-h-0 overflow-auto p-3">
        <div className="flex items-baseline justify-between px-2 pt-1 pb-3">
          <h2 className="font-semibold">镜头</h2>
          <span className="text-[12px] text-black/45">{project.mode === 'remake' ? '原片 ｜ 新片' : '新片'}</span>
        </div>
        <ol className="grid gap-1.5">
          {project.shots.map((s) => (
            <li key={s.id}>
              <ShotRow project={project} shot={s} selected={s.id === shot.id} onSelect={() => onSelect(s.id)} />
            </li>
          ))}
        </ol>
      </aside>

      <section className="panel min-h-0 overflow-auto p-5">
        <div className="flex items-center gap-3">
          <h2 className="text-xl font-semibold">镜头 {i + 1}</h2>
          {shot.purpose && <span className="rounded-full bg-[#3291ff]/12 px-2.5 py-0.5 text-[12px] font-medium text-[#1f6fd1]">{shot.purpose}</span>}
          <span className="tnum text-[13px] text-black/45">
            {fmtTime(shot.start)} 起 · {shot.duration} 秒
          </span>
          <div className="flex-1" />
          <ModeSwitch ctx={ctx} />
          <GlassButtonGroup aria-label="切换镜头">
            <GlassButtonGroupItem aria-label="上一个镜头" disabled={i === 0} onClick={() => onSelect(project.shots[i - 1].id)}>
              <HugeiconsIcon icon={ArrowLeft01Icon} />
            </GlassButtonGroupItem>
            <GlassButtonGroupItem aria-label="下一个镜头" disabled={i === project.shots.length - 1} onClick={() => onSelect(project.shots[i + 1].id)}>
              <HugeiconsIcon icon={ArrowRight01Icon} />
            </GlassButtonGroupItem>
          </GlassButtonGroup>
        </div>
        <ShotDetail key={shot.id} ctx={ctx} shot={shot} />
      </section>
    </div>
  )
}

function ShotDetail({ ctx, shot }: { ctx: Ctx; shot: Shot }) {
  const { project } = ctx
  const [manual, setManual] = useState(shot.promptOverride !== null)
  const save = async (b: Partial<Shot>) => {
    const p = await attempt(() => api.patchShot(project.id, shot.id, b))
    if (p) ctx.apply(p)
  }
  const blurSave = (field: keyof Shot) => (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (e.target.value !== (shot[field] ?? '')) save({ [field]: e.target.value } as Partial<Shot>)
  }
  const version = shot.versions.find((v) => v.id === shot.selectedVersion) ?? shot.versions.at(-1)
  const sizes = shot.shotSize && !SIZES.includes(shot.shotSize) ? [shot.shotSize, ...SIZES] : SIZES
  const est = estimate(project, shot.genSeconds)
  const label = shot.status === 'done' || shot.versions.length ? '重新生成这个镜头' : '生成这个镜头'

  return (
    <>
      <div className="mt-4 grid grid-cols-2 gap-4">
        {project.mode === 'remake' ? (
          <Player label="原片" note="只学运镜和动作" src={fileUrl(project.id, shot.clip)} poster={fileUrl(project.id, shot.keyframe)} />
        ) : (
          <RefsPanel project={project} shot={shot} />
        )}
        <Player
          label="新镜头"
          note={project.video ? `${project.video.provider} · ${project.video.model}` : '还没选出视频的模型'}
          src={fileUrl(project.id, version?.file)}
          poster={fileUrl(project.id, version?.thumb ?? (shot.refs.firstFrame ? shot.frame?.file : undefined))}
          empty={shot.status === 'running' ? '生成中…' : shot.status === 'failed' ? '生成失败' : version || !shot.frame || !shot.refs.firstFrame ? '还没生成' : '首帧，还没生成视频'}
          versions={shot.versions.map((v, k) => ({ value: v.id, label: `第 ${k + 1} 版` }))}
          version={version?.id}
          onVersion={(id) => save({ selectedVersion: id })}
        />
      </div>

      {shot.status === 'failed' && (() => {
        const resumable = !!shot.gen.taskId && shot.gen.submitState !== 'remote_failed'
        const unknown = !shot.gen.taskId && shot.gen.submitState === 'unknown'
        return (
          <div className="mt-4 flex flex-wrap items-start gap-3 rounded-[18px] bg-bad/8 px-4 py-3 text-[13px] text-bad">
            <HugeiconsIcon icon={Alert02Icon} size={18} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">{shot.gen.error || '生成失败'}</span>
            {resumable && (
              <div className="flex flex-wrap gap-2">
                <GlassButton size="sm" material="tinted" className="bg-white text-ink" onClick={async () => { await attempt(() => api.resumeShot(project.id, shot.id), '已继续查询当前任务'); ctx.refresh() }}>
                  接着查（仅查询当前任务）
                </GlassButton>
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-black/[0.06] text-ink"
                  onClick={() => {
                    if (!window.confirm('上次任务可能仍在厂商侧运行并计费。确定放弃继续查询，另开一次新的付费生成吗？')) return
                    ctx.askQuote({ shots: [shot.id], forceResubmit: true })
                  }}
                >
                  另开新任务
                </GlassButton>
              </div>
            )}
            {unknown && (
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-white text-ink"
                onClick={() => {
                  if (!window.confirm('上次提交结果未知，厂商侧可能已在生成并扣费。请先到厂商控制台确认；确定要另开一次新的付费生成吗？')) return
                  ctx.askQuote({ shots: [shot.id], forceResubmit: true })
                }}
              >
                另开新任务
              </GlassButton>
            )}
          </div>
        )
      })()}
      {shot.analysis?.error && <p className="mt-3 text-[12px] text-black/50">这个镜头没看懂（{shot.analysis.error}），下面的内容可以手动补。</p>}

      <div className="mt-6 grid grid-cols-2 gap-x-4 gap-y-4">
        <GlassSelect label="景别" className="w-full" value={shot.shotSize || null} placeholder="选景别" onValueChange={(v) => v && save({ shotSize: v })} options={sizes.map((s) => ({ value: s, label: s }))} />
        <GlassSelect
          label="场景"
          className="w-full"
          value={shot.sceneId ?? '__none'}
          onValueChange={(v) => save({ sceneId: v === '__none' ? null : v })}
          options={[{ value: '__none', label: '不指定' }, ...project.scenes.map((s) => ({ value: s.id, label: s.name ? `${s.name}${project.mode === 'remake' ? `（原：${s.label}）` : ''}` : s.label }))]}
        />
        <Field label="出场人物" wide>
          <div className="flex flex-wrap gap-2">
            {project.cast.length === 0 && <span className="text-[13px] text-black/45">没有人物，去“人物与场景”里加</span>}
            {project.cast.map((c) => {
              const on = shot.castIds.includes(c.id)
              return (
                <button
                  key={c.id}
                  aria-pressed={on}
                  onClick={() => save({ castIds: on ? shot.castIds.filter((x) => x !== c.id) : [...shot.castIds, c.id] })}
                  className={cn('h-9 rounded-full px-4 text-[13px] transition-colors outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]', on ? 'bg-ink text-white' : 'bg-black/[0.05] text-black/70 hover:bg-black/[0.09]')}
                >
                  {c.name || c.label}
                </button>
              )
            })}
          </div>
        </Field>
        <Field label="运镜">
          <GlassInput size="lg" material="tinted" className="w-full bg-white" defaultValue={shot.camera} onBlur={blurSave('camera')} clearLabel="清空" />
        </Field>
        <Field label="情绪">
          <GlassInput size="lg" material="tinted" className="w-full bg-white" defaultValue={shot.emotion} onBlur={blurSave('emotion')} clearLabel="清空" />
        </Field>
        <Field label="画面里发生什么" wide>
          <textarea className="textarea min-h-[76px]" defaultValue={shot.action} onBlur={blurSave('action')} />
        </Field>
        <Field label="光线">
          <GlassInput size="lg" material="tinted" className="w-full bg-white" defaultValue={shot.lighting} onBlur={blurSave('lighting')} clearLabel="清空" />
        </Field>
        <Field label="台词">
          <GlassInput size="lg" material="tinted" className="w-full bg-white" defaultValue={shot.dialogue} placeholder="没有台词就空着" onBlur={blurSave('dialogue')} clearLabel="清空" />
        </Field>
      </div>

      {shot.refs.firstFrame && <FramePanel ctx={ctx} shot={shot} />}

      <div className="mt-6 rounded-[20px] bg-black/[0.035] p-4">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold">给视频模型的提示词</h3>
          {manual ? (
            <GlassButton size="sm" material="tinted" className="bg-white" onClick={() => { setManual(false); save({ promptOverride: null }) }}>
              恢复自动
            </GlassButton>
          ) : (
            <GlassButton size="sm" material="tinted" className="bg-white" onClick={() => setManual(true)}>
              手动改
            </GlassButton>
          )}
        </div>
        {manual ? (
          <textarea className="textarea min-h-[150px] text-[13px]" defaultValue={shot.promptOverride ?? shot.prompt} onBlur={(e) => save({ promptOverride: e.target.value })} />
        ) : (
          <p className="text-[13px] leading-relaxed whitespace-pre-line text-black/65">{shot.prompt}</p>
        )}
        <p className="mt-2 text-[12px] text-black/45">
          {manual ? '手动改过以后，上面的字段再改也不会自动更新提示词。' : '上面的字段改了，这里会自动更新。'}
          {shot.refs.images.length > 0 && ` 会带上参考图：${shot.refs.images.join('、')}。`}
          {shot.refs.firstFrame && ' 这个模型从首帧开始动，首帧见上面。'}
        </p>
      </div>

      <div className="mt-5 flex items-center gap-3">
        <GlassButton
          size="lg"
          material="tinted"
          className="bg-ink text-white"
          disabled={shot.status === 'running'}
          onClick={() => {
            if (shot.status === 'failed' && shot.gen.taskId && shot.gen.submitState !== 'remote_failed') {
              if (!window.confirm('上次任务可能仍在厂商侧运行并计费。确定放弃继续查询，另开一次新的付费生成吗？')) return
              ctx.askQuote({ shots: [shot.id], forceResubmit: true })
              return
            }
            if (shot.status === 'failed' && !shot.gen.taskId && shot.gen.submitState === 'unknown') {
              if (!window.confirm('上次提交结果未知，厂商侧可能已在生成并扣费。请先到厂商控制台确认；确定要另开一次新的付费生成吗？')) return
              ctx.askQuote({ shots: [shot.id], forceResubmit: true })
              return
            }
            ctx.askQuote({ shots: [shot.id] })
          }}
        >
          {shot.status === 'running' ? '生成中…' : label}
          {est && shot.status !== 'running' && <span className="ml-1 font-normal opacity-70">· {est}</span>}
        </GlassButton>
        {project.mode === 'remake' && (
          <span className="flex items-center gap-1.5 text-[13px] text-black/55">
            {shot.refs.video ? (
              <>
                <HugeiconsIcon icon={Tick02Icon} size={16} className="text-ok" />
                会用原片做动作参考，复刻更像
              </>
            ) : project.video?.motionRef ? (
              '已关闭原片动作参考'
            ) : (
              '这个模型不能用原片做参考，只按文字描述复刻'
            )}
          </span>
        )}
      </div>
    </>
  )
}

export function Field({ label, wide, children }: { label: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={cn(wide && 'col-span-2')}>
      <span className="field-label">{label}</span>
      {children}
    </div>
  )
}

function ShotRow({ project, shot, selected, onSelect }: { project: Project; shot: Shot; selected: boolean; onSelect: () => void }) {
  const v = shot.versions.find((x) => x.id === shot.selectedVersion) ?? shot.versions.at(-1)
  const remake = project.mode === 'remake'
  return (
    <button
      onClick={onSelect}
      aria-current={selected}
      className={cn(
        'grid w-full items-start gap-2.5 rounded-[18px] p-2 text-left transition-colors outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]',
        remake ? 'grid-cols-[18px_52px_52px_minmax(0,1fr)]' : 'grid-cols-[18px_52px_minmax(0,1fr)]',
        selected ? 'bg-white shadow-[0_0_0_1.5px_#16181d]' : 'hover:bg-white/70',
      )}
    >
      <span className="pt-0.5 text-center text-[13px] font-semibold text-black/50">{shot.index + 1}</span>
      {remake && (shot.keyframe ? <img src={fileUrl(project.id, shot.keyframe)} alt="" className="aspect-[9/16] w-full rounded-[10px] object-cover" /> : <span className="aspect-[9/16] w-full rounded-[10px] bg-black/5" />)}
      {v?.thumb ? (
        <img src={fileUrl(project.id, v.thumb)} alt="" className={cn('aspect-[9/16] w-full rounded-[10px] object-cover', shot.status === 'running' && 'opacity-50')} />
      ) : shot.frame && shot.refs.firstFrame && shot.status === 'idle' ? (
        <span className="relative aspect-[9/16] w-full overflow-hidden rounded-[10px]">
          <img src={fileUrl(project.id, shot.frame.file)} alt="" className="h-full w-full object-cover opacity-70" />
          <span className="absolute inset-x-0 bottom-0 bg-black/45 py-0.5 text-center text-[10px] text-white">首帧</span>
        </span>
      ) : (
        <span
          className={cn(
            'grid aspect-[9/16] w-full place-items-center rounded-[10px] text-center text-[10px] leading-tight',
            shot.status === 'running' && 'bg-[#3291ff]/10 text-[#1f6fd1]',
            shot.status === 'failed' && 'bg-bad/10 text-bad',
            shot.status === 'idle' && 'border border-dashed border-black/15 text-black/35',
          )}
        >
          {shot.status === 'running' ? '生成中' : shot.status === 'failed' ? '失败' : '未生成'}
        </span>
      )}
      <span className="grid gap-0.5 pt-0.5 text-[12px] leading-snug">
        <span className="tnum text-[13px] font-medium">{fmtTime(shot.start)}</span>
        <span className="tnum text-black/45">{shot.duration} 秒</span>
        <span className="mt-1 flex items-center gap-1.5 text-black/60">
          <span className={cn('size-1.5 rounded-full', statusDot[shot.status], shot.status === 'running' && 'animate-pulse')} />
          {statusText[shot.status]}
        </span>
        {!remake && <span className="line-clamp-2 text-black/45">{shot.action}</span>}
      </span>
    </button>
  )
}

export function Player({
  label,
  note,
  src,
  poster,
  empty = '没有画面',
  versions = [],
  version,
  onVersion,
}: {
  label: string
  note: string
  src?: string
  poster?: string
  empty?: string
  versions?: { value: string; label: string }[]
  version?: string
  onVersion?: (id: string) => void
}) {
  const ref = useRef<HTMLVideoElement>(null)
  const [playing, setPlaying] = useState(false)
  useEffect(() => setPlaying(false), [src])
  const toggle = () => {
    const v = ref.current
    if (!v) return
    if (v.paused) v.play().catch(() => {})
    else v.pause()
  }
  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex items-baseline justify-between gap-2 text-[13px]">
        <span className="font-medium">{label}</span>
        <span className="truncate text-black/45">{note}</span>
      </figcaption>
        <div className="relative isolate mx-auto flex h-[360px] w-full max-w-[560px] items-center justify-center overflow-hidden rounded-[22px] bg-black/5">
        {src ? (
          <video
            ref={ref}
            src={src}
            poster={poster}
            playsInline
            preload="metadata"
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onClick={toggle}
              className="absolute inset-0 -z-10 h-full w-full object-contain"
          />
        ) : poster ? (
          <>
            <img src={poster} alt="" className="absolute inset-0 -z-10 h-full w-full object-cover opacity-60" />
            <div className="grid h-full place-items-end p-3">
              <span className="rounded-full bg-black/55 px-3 py-1 text-[12px] text-white">{empty}</span>
            </div>
          </>
        ) : (
          <div className="grid h-full place-items-center text-sm text-black/40">{empty}</div>
        )}
        {src && (
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-between gap-2 p-3">
            <GlassButton className="w-10 !px-0" icon={<HugeiconsIcon icon={playing ? PauseIcon : PlayIcon} />} aria-label={playing ? `暂停${label}` : `播放${label}`} onClick={toggle} />
            {versions.length > 1 && version && onVersion && <GlassTabs aria-label="版本" size="sm" value={version} onValueChange={onVersion} options={versions.slice(-3)} />}
          </div>
        )}
      </div>
    </figure>
  )
}

function RefsPanel({ project, shot }: { project: Project; shot: Shot }) {
  const imgs = [
    ...shot.castIds.map((id) => project.cast.find((c) => c.id === id)).filter((c) => c?.image).map((c) => ({ src: c!.image!, label: c!.name || c!.label })),
    ...project.scenes.filter((s) => s.id === shot.sceneId && s.image).map((s) => ({ src: s.image!, label: s.name || s.label })),
  ]
  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex items-baseline justify-between text-[13px]">
        <span className="font-medium">参考图</span>
        <span className="text-black/45">生成时会带上</span>
      </figcaption>
      <div className={cn('grid content-start gap-2 rounded-[22px] p-3', imgs.length ? 'h-[360px] grid-cols-2 overflow-auto bg-black/[0.03]' : 'min-h-0 bg-black/[0.02]')}>
        {imgs.length ? (
          imgs.map((m) => (
            <div key={m.src}>
              <img src={fileUrl(project.id, m.src)} alt="" className="aspect-[3/4] w-full rounded-[14px] object-cover" />
              <div className="mt-1 text-[12px] text-black/55">{m.label}</div>
            </div>
          ))
        ) : (
          <p className="p-1 text-[13px] text-black/45">这个镜头还没有参考图。去“人物与场景”给人物上传照片或生成定妆照，镜头之间的人会更像同一个。</p>
        )}
      </div>
    </figure>
  )
}

/**
 * 首帧模式（图生视频模型）：先看首帧满不满意，再花钱出视频；也可以换成自己的图。
 * 一体化时用的是这一段第一个镜头的首帧，gen 传这一段的生成状态。
 */
export function FramePanel({ ctx, shot, gen, title = '首帧' }: { ctx: Ctx; shot: Shot; gen?: { running: boolean; message?: string | null }; title?: string }) {
  const { project } = ctx
  const file = useRef<HTMLInputElement>(null)
  const job = shot.frameJob
  const g = gen ?? { running: shot.status === 'running', message: shot.gen.message }
  const drawing = job?.status === 'running' || job?.status === 'queued' || (g.running && g.message === '正在画首帧')
  const locked = drawing || g.running
  const state = shot.frameState ?? 'none'
  const text = drawing
    ? '正在画首帧…'
    : job?.status === 'failed'
      ? `首帧没画出来：${job.error || '出错了'}`
      : state === 'ready'
        ? shot.frame?.manual
          ? '用的是你上传的首帧，生成视频会从这张图开始动。'
          : '首帧画好了，生成视频会从这张图开始动。不满意可以重画，或者换成自己的图。'
        : state === 'stale'
          ? '画完首帧以后，描述或人物改过了。生成视频时会按新的描述重画，也可以现在先重画看看。'
          : project.mode === 'remake'
            ? '这个模型要从一张首帧开始动：照原片这一帧的构图，把人和场景换成新的。可以先画出来看看，满意了再生成视频。'
            : '这个模型要从一张首帧开始动。可以先画出来看看，满意了再生成视频。'
  return (
    <div className="mt-6 flex gap-4 rounded-[20px] bg-black/[0.035] p-4">
      <div className="grid aspect-[9/16] h-[168px] shrink-0 place-items-center overflow-hidden rounded-[14px] bg-black/5 text-[12px] text-black/40">
        {shot.frame ? (
          <img
            src={fileUrl(project.id, shot.frame.file)}
            alt={`镜头 ${shot.index + 1} 的首帧`}
            className={cn('h-full w-full object-cover', (drawing || state === 'stale') && 'opacity-50')}
          />
        ) : drawing ? (
          '画首帧中'
        ) : (
          '还没有首帧'
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-3">
        <div>
          <h3 className="text-sm font-semibold">{title}</h3>
          <p className={cn('mt-1 text-[13px] leading-relaxed text-black/60', job?.status === 'failed' && !drawing && 'text-bad')}>{text}</p>
        </div>
        <div className="mt-auto flex flex-wrap gap-2">
          <GlassButton size="sm" material="tinted" className="bg-white" disabled={locked} onClick={() => ctx.askQuote({ frames: [shot.id] })}>
            {shot.frame ? '重画首帧' : '先画首帧'}
          </GlassButton>
          <GlassButton size="sm" material="tinted" className="bg-white" disabled={locked} onClick={() => file.current?.click()}>
            换成自己的图
          </GlassButton>
          {shot.frame && (
            <GlassButton
              size="sm"
              material="tinted"
              className="bg-white"
              disabled={locked}
              onClick={async () => {
                const p = await attempt(() => api.deleteFrame(project.id, shot.id))
                if (p) ctx.apply(p)
              }}
            >
              不用这张
            </GlassButton>
          )}
        </div>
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
              ctx.apply(await upload<Project>(`/api/projects/${project.id}/shots/${shot.id}/frame`, f, 'PUT'))
              toast.success('首帧换好了')
            } catch (err) {
              toast.error((err as Error).message)
            }
          }}
        />
      </div>
    </div>
  )
}
