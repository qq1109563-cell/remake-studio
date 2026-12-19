import { HugeiconsIcon } from '@hugeicons/react'
import { Alert02Icon, Tick02Icon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { GlassInput } from '@/components/liquid-glass/glass-input'
import { api, fileUrl, fmtTime, type Part, type Project, type Shot } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import type { Ctx } from '../Workspace'
import { ModeSwitch } from './ModeSwitch'
import { estimate, FramePanel, Player } from './ShotsView'

/** 一体化：几个镜头写进一段描述，一次生成整条（太长时分几段） */
export function WholeView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const [sel, setSel] = useState<string | null>(null)
  const part = project.parts.find((x) => x.id === sel) ?? project.parts[0]
  if (!part) return <section className="panel grid place-items-center text-sm text-black/50">还没有镜头</section>
  const multi = project.parts.length > 1
  const total = Math.round(project.shots.reduce((n, s) => n + (s.duration || 0), 0))
  return (
    <section className="panel min-h-0 overflow-auto p-5">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-xl font-semibold">{multi ? `第 ${part.index + 1} 段` : '整条视频'}</h2>
        <span className="tnum text-[13px] text-black/45">
          {part.shotIds.length} 个镜头 · {part.duration} 秒 · 一次生成
        </span>
        <div className="flex-1" />
        <ModeSwitch ctx={ctx} />
      </div>
      {multi && (
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <GlassTabs
            aria-label="分段"
            size="sm"
            value={part.id}
            onValueChange={setSel}
            options={project.parts.map((x) => ({ value: x.id, label: `第 ${x.index + 1} 段${x.status === 'done' ? ' ✓' : ''}` }))}
          />
          <span className="text-[12px] text-black/50">
            原片 {total} 秒，这个模型一次最长 {project.video?.caps.maxDuration} 秒，分成 {project.parts.length} 段，每段一次生成，合成时接起来。
          </span>
        </div>
      )}
      <PartDetail key={part.id} ctx={ctx} part={part} />
    </section>
  )
}

function PartDetail({ ctx, part }: { ctx: Ctx; part: Part }) {
  const { project } = ctx
  const shots = part.shotIds.map((id) => project.shots.find((s) => s.id === id)).filter((s): s is Shot => !!s)
  const first = shots[0]
  const version = part.versions.find((v) => v.id === part.selectedVersion) ?? part.versions.at(-1)
  const [manual, setManual] = useState(part.promptOverride !== null)
  const savePart = async (b: { promptOverride?: string | null; selectedVersion?: string }) => {
    const p = await attempt(() => api.patchPart(project.id, part.id, b))
    if (p) ctx.apply(p)
  }
  const running = part.status === 'running'
  const est = estimate(project, part.genSeconds)
  const whole = project.parts.length === 1
  const label = part.versions.length ? (whole ? '重新生成整条' : '重新生成这一段') : whole ? '生成整条视频' : '生成这一段'
  const src = project.source?.file ? `${fileUrl(project.id, project.source.file)}#t=${part.start.toFixed(1)},${part.end.toFixed(1)}` : undefined
  const frameShown = part.refs.firstFrame && first?.frame && !version

  return (
    <>
      <div className="mt-4 grid grid-cols-2 gap-4">
        {project.mode === 'remake' ? (
          <Player label="原片" note={project.parts.length > 1 ? `${fmtTime(part.start)}–${fmtTime(part.end)}` : '只学节奏、运镜和动作'} src={src} poster={fileUrl(project.id, first?.keyframe)} />
        ) : (
          <PartRefs project={project} shots={shots} />
        )}
        <Player
          label={whole ? '新视频' : '这一段'}
          note={project.video ? `${project.video.provider} · ${project.video.model}` : '还没选出视频的模型'}
          src={fileUrl(project.id, version?.file)}
          poster={fileUrl(project.id, version?.thumb ?? (frameShown ? first.frame!.file : undefined))}
          empty={running ? part.gen?.message || '生成中…' : part.status === 'failed' ? '生成失败' : frameShown ? '首帧，还没生成视频' : '还没生成'}
          versions={part.versions.map((v, k) => ({ value: v.id, label: `第 ${k + 1} 版` }))}
          version={version?.id}
          onVersion={(id) => savePart({ selectedVersion: id })}
        />
      </div>

      {part.status === 'failed' && (() => {
        const resumable = !!part.gen?.taskId && part.gen?.submitState !== 'remote_failed'
        const unknown = !part.gen?.taskId && part.gen?.submitState === 'unknown'
        return (
          <div className="mt-4 flex flex-wrap items-start gap-3 rounded-[18px] bg-bad/8 px-4 py-3 text-[13px] text-bad">
            <HugeiconsIcon icon={Alert02Icon} size={18} className="mt-0.5 shrink-0" />
            <span className="min-w-0 flex-1">{part.gen?.error || '生成失败'}</span>
            {resumable && (
              <div className="flex flex-wrap gap-2">
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-white text-ink"
                  onClick={async () => {
                    await attempt(() => api.resumePart(project.id, part.id), '已继续查询当前任务')
                    ctx.refresh()
                  }}
                >
                  接着查（仅查询当前任务）
                </GlassButton>
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-black/[0.06] text-ink"
                  onClick={() => {
                    if (!window.confirm('上次任务可能仍在厂商侧运行并计费。确定放弃继续查询，另开一次新的付费生成吗？')) return
                    ctx.askQuote({ parts: [part.id], forceResubmit: true })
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
                  ctx.askQuote({ parts: [part.id], forceResubmit: true })
                }}
              >
                另开新任务
              </GlassButton>
            )}
          </div>
        )
      })()}

      {part.refs.firstFrame && first && <FramePanel ctx={ctx} shot={first} gen={{ running, message: part.gen?.message }} title="开头首帧" />}

      <div className="mt-6">
        <div className="mb-2 flex items-baseline justify-between">
          <h3 className="text-sm font-semibold">分镜</h3>
          <span className="text-[12px] text-black/45">改了会自动写进下面的描述</span>
        </div>
        <ol className="grid gap-2">
          {shots.map((s, k) => (
            <ShotLine key={s.id} ctx={ctx} shot={s} no={k + 1} />
          ))}
        </ol>
      </div>

      <div className="mt-6 rounded-[20px] bg-black/[0.035] p-4">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold">给视频模型的描述</h3>
          {manual ? (
            <GlassButton
              size="sm"
              material="tinted"
              className="bg-white"
              onClick={() => {
                setManual(false)
                savePart({ promptOverride: null })
              }}
            >
              恢复自动
            </GlassButton>
          ) : (
            <GlassButton size="sm" material="tinted" className="bg-white" onClick={() => setManual(true)}>
              手动改
            </GlassButton>
          )}
        </div>
        {manual ? (
          <textarea className="textarea min-h-[180px] text-[13px]" defaultValue={part.promptOverride ?? part.prompt} onBlur={(e) => savePart({ promptOverride: e.target.value })} />
        ) : (
          <p className="text-[13px] leading-relaxed whitespace-pre-line text-black/65">{part.prompt}</p>
        )}
        <p className="mt-2 text-[12px] text-black/45">
          {manual ? '手动改过以后，分镜再改也不会自动更新这段描述。' : '分镜、人物、场景改了，这里会自动更新。'}
          {part.refs.images.length > 0 && ` 会带上参考图：${part.refs.images.join('、')}。`}
          {part.refs.firstFrame && ' 这个模型从首帧开始动，首帧见上面。'}
        </p>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <GlassButton
          size="lg"
          material="tinted"
          className="bg-ink text-white"
          disabled={running}
          onClick={() => {
            if (part.status === 'failed' && part.gen?.taskId && part.gen?.submitState !== 'remote_failed') {
              if (!window.confirm('上次任务可能仍在厂商侧运行并计费。确定放弃继续查询，另开一次新的付费生成吗？')) return
              ctx.askQuote({ parts: [part.id], forceResubmit: true })
              return
            }
            if (part.status === 'failed' && !part.gen?.taskId && part.gen?.submitState === 'unknown') {
              if (!window.confirm('上次提交结果未知，厂商侧可能已在生成并扣费。请先到厂商控制台确认；确定要另开一次新的付费生成吗？')) return
              ctx.askQuote({ parts: [part.id], forceResubmit: true })
              return
            }
            ctx.askQuote({ parts: [part.id] })
          }}
        >
          {running ? part.gen?.message || '生成中…' : label}
          {est && !running && <span className="ml-1 font-normal opacity-70">· {est}</span>}
        </GlassButton>
        {part.genSeconds && <span className="tnum text-[13px] text-black/50">生成 {part.genSeconds} 秒</span>}
        {project.mode === 'remake' && (
          <span className="flex items-center gap-1.5 text-[13px] text-black/55">
            {part.refs.video ? (
              <>
                <HugeiconsIcon icon={Tick02Icon} size={16} className="text-ok" />
                会把原片当参考视频，节奏和动作更像
              </>
            ) : project.video?.motionRef ? (
              '已关闭原片动作参考'
            ) : (
              '这个模型不能用原片做参考，只按描述复刻'
            )}
          </span>
        )}
      </div>
    </>
  )
}

/** 分镜里的一行：画面和台词可以直接改，其它字段显示出来 */
function ShotLine({ ctx, shot, no }: { ctx: Ctx; shot: Shot; no: number }) {
  const { project } = ctx
  const save = async (b: Partial<Shot>) => {
    const p = await attempt(() => api.patchShot(project.id, shot.id, b))
    if (p) ctx.apply(p)
  }
  const cast = shot.castIds.map((id) => project.cast.find((c) => c.id === id)).filter(Boolean).map((c) => c!.name || c!.label)
  const scene = project.scenes.find((s) => s.id === shot.sceneId)
  const meta = [shot.shotSize, shot.camera, `${shot.duration} 秒`, cast.length ? cast.join('、') : '', scene ? scene.name || scene.label : ''].filter(Boolean).join(' · ')
  return (
    <li className="grid grid-cols-[22px_44px_minmax(0,1fr)] items-start gap-3 rounded-[18px] bg-white/70 p-2.5">
      <span className="pt-1 text-center text-[13px] font-semibold text-black/45">{no}</span>
      {shot.keyframe ? <img src={fileUrl(project.id, shot.keyframe)} alt="" className="aspect-[9/16] w-full rounded-[10px] object-cover" /> : <span className="aspect-[9/16] w-full rounded-[10px] bg-black/5" />}
      <div className="grid min-w-0 gap-2">
        <span className="truncate text-[12px] text-black/50">{meta}</span>
        <textarea aria-label={`镜头 ${no} 画面`} className="textarea min-h-[52px] text-[13px]" defaultValue={shot.action} onBlur={(e) => e.target.value !== shot.action && save({ action: e.target.value })} />
        <GlassInput
          aria-label={`镜头 ${no} 台词`}
          material="tinted"
          className="w-full bg-white"
          defaultValue={shot.dialogue}
          placeholder="台词（没有就空着）"
          onBlur={(e: React.FocusEvent<HTMLInputElement>) => e.target.value !== shot.dialogue && save({ dialogue: e.target.value })}
          clearLabel="清空"
        />
      </div>
    </li>
  )
}

/** 原创项目没有原片：显示这一段会带的参考图 */
function PartRefs({ project, shots }: { project: Project; shots: Shot[] }) {
  const castIds = [...new Set(shots.flatMap((s) => s.castIds))]
  const sceneIds = [...new Set(shots.map((s) => s.sceneId).filter(Boolean))]
  const imgs = [
    ...castIds.map((id) => project.cast.find((c) => c.id === id)).filter((c) => c?.image).map((c) => ({ src: c!.image!, label: c!.name || c!.label })),
    ...sceneIds.map((id) => project.scenes.find((s) => s.id === id)).filter((s) => s?.image).map((s) => ({ src: s!.image!, label: s!.name || s!.label })),
  ]
  return (
    <figure className="m-0">
      <figcaption className="mb-2 flex items-baseline justify-between text-[13px]">
        <span className="font-medium">参考图</span>
        <span className="text-black/45">生成时会带上</span>
      </figcaption>
      <div className={`grid content-start gap-2 rounded-[22px] p-3 ${imgs.length ? 'h-[360px] grid-cols-2 overflow-auto bg-black/[0.03]' : 'min-h-0 bg-black/[0.02]'}`}>
        {imgs.length ? (
          imgs.map((m) => (
            <div key={m.src}>
              <img src={fileUrl(project.id, m.src)} alt="" className="aspect-[3/4] w-full rounded-[14px] object-cover" />
              <div className="mt-1 text-[12px] text-black/55">{m.label}</div>
            </div>
          ))
        ) : (
          <p className="p-1 text-[13px] text-black/45">还没有参考图。去“人物与场景”给人物上传照片或生成定妆照，人会更稳定。</p>
        )}
      </div>
    </figure>
  )
}
