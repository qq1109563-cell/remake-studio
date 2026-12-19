import { HugeiconsIcon } from '@hugeicons/react'
import { AiMagicIcon, ArrowRight02Icon, Delete02Icon, PlusSignIcon, Upload04Icon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState } from 'react'
import { GlassButton } from '@/components/liquid-glass'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, fileUrl, upload, type Person, type Project } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import type { Ctx } from '../Workspace'

type Kind = 'cast' | 'scenes'

export function CastView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const remake = project.mode === 'remake'
  const add = async (kind: Kind) => {
    const p = await attempt(() => api.addPerson(project.id, kind, {}))
    if (p) ctx.apply(p)
  }
  return (
    <section className="panel min-h-0 overflow-auto p-6">
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold">人物</h2>
          <p className="mt-1 text-sm text-black/55">
            {remake ? '左边是原片里的人，右边是要换成的人。' : '剧本里的人物。'}只改文字也行；传一张照片或生成定妆照，每个镜头里的人会更像同一个。上传真人照片要有本人同意。
          </p>
        </div>
        <GlassButton size="sm" material="tinted" className="bg-white" icon={<HugeiconsIcon icon={PlusSignIcon} />} iconPosition="start" onClick={() => add('cast')}>
          加人物
        </GlassButton>
      </div>
      <Grid ctx={ctx} kind="cast" items={project.cast} />

      <div className="mt-9 flex items-end justify-between gap-4">
        <h2 className="text-xl font-semibold">场景</h2>
        <GlassButton size="sm" material="tinted" className="bg-white" icon={<HugeiconsIcon icon={PlusSignIcon} />} iconPosition="start" onClick={() => add('scenes')}>
          加场景
        </GlassButton>
      </div>
      <Grid ctx={ctx} kind="scenes" items={project.scenes} />
    </section>
  )
}

function Grid({ ctx, kind, items }: { ctx: Ctx; kind: Kind; items: Person[] }) {
  if (!items.length) return <p className="mt-4 rounded-[20px] border border-dashed border-black/12 px-5 py-6 text-center text-[13px] text-black/50">{kind === 'cast' ? '没有识别出人物，可以手动加。' : '没有识别出场景，可以手动加。'}</p>
  return (
    <div className="mt-4 grid grid-cols-2 gap-3">
      {items.map((it) => (
        <SwapCard key={it.id} ctx={ctx} kind={kind} item={it} />
      ))}
    </div>
  )
}

function usedIn(project: Project, kind: Kind, id: string) {
  const nums = project.shots.filter((s) => (kind === 'cast' ? s.castIds.includes(id) : s.sceneId === id)).map((s) => s.index + 1)
  return nums.length ? `出现在镜头 ${nums.join('、')}` : '还没有镜头用到'
}

function SwapCard({ ctx, kind, item }: { ctx: Ctx; kind: Kind; item: Person }) {
  const { project } = ctx
  const file = useRef<HTMLInputElement>(null)
  const isCast = kind === 'cast'
  const box = isCast ? 'aspect-[3/4] w-[96px]' : 'aspect-[16/10] w-[132px]'
  const save = async (b: object) => {
    const p = await attempt(() => api.patchPerson(project.id, kind, item.id, b))
    if (p) ctx.apply(p)
  }
  const remake = project.mode === 'remake'
  // 复刻时“新的样子”还是原片的描述，就当没写（框里空着，不写就保持原片的样子）
  const shownLook = remake && item.look === item.originalLook ? '' : item.look
  const [name, setName] = useState(item.name)
  const [look, setLook] = useState(shownLook)
  useEffect(() => setName(item.name), [item.name])
  useEffect(() => setLook(shownLook), [shownLook])
  const lookRef = useRef<HTMLTextAreaElement>(null)
  /** 先把没保存的字存上，再生成（避免按旧描述生成） */
  const flush = async () => {
    const b: Record<string, string> = {}
    if (name !== item.name) b.name = name
    if (look !== shownLook) b.look = look
    if (Object.keys(b).length) await save(b)
  }
  const generate = async () => {
    if (!look.trim()) {
      toast.error(isCast ? (remake ? '先在框里写要换成什么样的人，再生成定妆照' : '先写这个人的样子，再生成定妆照') : remake ? '先在框里写要换成什么样的场景，再生成场景图' : '先写这个场景的样子，再生成场景图')
      lookRef.current?.focus()
      return
    }
    await flush()
    ctx.askQuote(isCast ? { cast: [item.id] } : { scenes: [item.id] })
  }
  const running = item.imageJob?.status === 'running'
  const price = project.image?.price ? `约 ${project.image.price} 元` : project.image?.providerType === 'jimeng' ? '先报价' : ''
  return (
    <article className="rounded-[22px] border border-black/6 bg-white/90 p-4">
      <div className="flex items-center gap-2.5">
        {project.mode === 'remake' && (
          <>
            {item.originalImage ? <img src={fileUrl(project.id, item.originalImage)} alt={`原片里的${item.label}`} className={`${box} rounded-[14px] object-cover`} /> : <span className={`${box} rounded-[14px] bg-black/5`} />}
            <HugeiconsIcon icon={ArrowRight02Icon} size={18} className="shrink-0 text-black/30" />
          </>
        )}
        {item.image ? (
          <img src={fileUrl(project.id, item.image)} alt={`新的${item.name || item.label}`} className={`${box} rounded-[14px] object-cover object-top ${running ? 'opacity-50' : ''}`} />
        ) : (
          <div className={`${box} grid place-items-center rounded-[14px] border border-dashed border-black/15 text-center text-[12px] text-black/40`}>{running ? '生成中…' : '还没有图'}</div>
        )}
        <div className="ml-2 min-w-0 flex-1">
          <div className="text-[13px] text-black/45">{project.mode === 'remake' ? `原片：${item.label}` : item.label}</div>
          {item.originalLook && <div className="mt-0.5 line-clamp-3 text-[12px] text-black/40">{item.originalLook}</div>}
          {item.imageJob?.status === 'failed' && <div className="mt-1 text-[12px] text-bad">出图失败：{item.imageJob.error}</div>}
        </div>
        <GlassButton
          size="sm"
          material="tinted"
          className="w-8 shrink-0 self-start !px-0 bg-black/[0.04]"
          icon={<HugeiconsIcon icon={Delete02Icon} />}
          aria-label={`删除${item.name || item.label}`}
          onClick={async () => {
            if (!confirm(`删除“${item.name || item.label}”？镜头里对它的引用也会去掉。`)) return
            const p = await attempt(() => api.deletePerson(project.id, kind, item.id))
            if (p) ctx.apply(p)
          }}
        />
      </div>

      <div className="mt-4 grid gap-3">
        <input
          className="h-11 rounded-full border border-black/8 bg-black/[0.03] px-4 outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={isCast ? '新名字，比如 阿杰' : '新场景名，比如 男生宿舍'}
          aria-label={isCast ? '新人物的名字' : '新场景的名字'}
          onBlur={(e) => e.target.value !== item.name && save({ name: e.target.value })}
        />
        <textarea
          ref={lookRef}
          className="textarea min-h-[72px] text-[14px]"
          value={look}
          onChange={(e) => setLook(e.target.value)}
          aria-label={isCast ? '新人物的样子' : '新场景的样子'}
          placeholder={
            isCast
              ? `${remake ? '换成什么样的人？' : ''}年龄、发型、穿着，比如 十九岁，寸头，灰色连帽卫衣${remake ? '。不写就保持原片的样子' : ''}`
              : `${remake ? '换成什么场景？' : ''}在哪、什么时间、有什么，比如 男生宿舍，上下铺，晚上只开台灯${remake ? '。不写就保持原片的样子' : ''}`
          }
          onBlur={(e) => e.target.value !== shownLook && save({ look: e.target.value })}
        />
        <div className="flex items-center gap-2">
          <span className="mr-auto truncate text-[12px] text-black/45">{usedIn(project, kind, item.id)}</span>
          <GlassButton size="sm" material="tinted" className="bg-white" icon={<HugeiconsIcon icon={Upload04Icon} />} iconPosition="start" onClick={() => file.current?.click()}>
            {isCast ? '上传照片' : '上传图片'}
          </GlassButton>
          <GlassButton
            size="sm"
            material="tinted"
            className="bg-white"
            disabled={running}
            icon={<HugeiconsIcon icon={AiMagicIcon} />}
            iconPosition="start"
            onClick={generate}
          >
            {isCast ? '生成定妆照' : '生成场景图'}
            {price && ` · ${price}`}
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
                ctx.apply(await upload<Project>(`/api/projects/${project.id}/${kind}/${item.id}/image`, f, 'PUT'))
              } catch (err) {
                toast.error((err as Error).message)
              }
            }}
          />
        </div>
      </div>
    </article>
  )
}
