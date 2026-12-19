import { GlassButton } from '@/components/liquid-glass'
import { fileUrl, fmtTime } from '@/lib/api'
import { go } from '@/lib/nav'
import type { Ctx } from '../Workspace'

export function ReportView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const r = project.report
  const remake = project.mode === 'remake'
  return (
    <section className="panel min-h-0 overflow-auto p-6">
      <div className="flex items-start gap-6">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold">{remake ? '这条视频为什么火' : project.title}</h2>
          <p className="mt-1 text-[15px] text-black/60">{r?.summary || (remake ? '还没有拆解结果' : project.idea)}</p>
        </div>
        <GlassButton size="lg" material="tinted" className="bg-ink text-white" onClick={() => go(`/p/${project.id}/cast`)}>
          {remake ? '开始换人换景' : '看人物和场景'}
        </GlassButton>
      </div>

      {project.warnings?.map((w) => (
        <p key={w} className="mt-4 rounded-2xl bg-[#ffb020]/12 px-4 py-2.5 text-[13px] text-[#8a5a00]">
          {w}
        </p>
      ))}

      {r?.hook && (
        <p className="mt-5 rounded-[18px] bg-[#3291ff]/8 px-4 py-3 text-[14px]">
          <b className="mr-2 font-semibold text-[#1f6fd1]">开头</b>
          {r.hook}
        </p>
      )}

      {!!r?.whyViral.length && (
        <ol className="mt-3 grid gap-2">
          {r.whyViral.map((t, i) => (
            <li key={i} className="flex gap-3 rounded-[18px] bg-white/80 px-4 py-3 text-[14px] leading-relaxed">
              <span className="tnum font-semibold text-[#3291ff]">{i + 1}</span>
              {t}
            </li>
          ))}
        </ol>
      )}

      <h3 className="mt-8 font-semibold">{remake ? '节奏' : '分镜'}</h3>
      <div className={`mt-3 flex gap-2 overflow-x-auto pb-2 ${project.shots.length === 1 ? 'grid grid-cols-[100px_minmax(0,1fr)] items-start' : ''}`}>
        {project.shots.map((s) => (
          <button key={s.id} onClick={() => go(`/p/${project.id}/shots`)} className={project.shots.length === 1 ? 'w-[100px] text-left' : 'w-[112px] shrink-0 text-left'}>
            {s.keyframe || s.versions.length ? (
              <img src={fileUrl(project.id, s.keyframe || s.versions.at(-1)?.thumb)} alt="" className="h-[100px] w-full rounded-[14px] object-contain" />
            ) : (
              <span className="grid aspect-[9/16] w-full place-items-center rounded-[14px] bg-white/80 p-2 text-center text-[11px] leading-snug text-black/55">{s.action.slice(0, 40)}</span>
            )}
            <span className="mt-1.5 block text-[12px] leading-snug">
              <span className="tnum text-black/45">
                {fmtTime(s.start)} · {s.duration} 秒
              </span>
              <br />
              <span className="font-medium">{s.purpose || s.shotSize || `镜头 ${s.index + 1}`}</span>
            </span>
          </button>
        ))}
      </div>

      {!!r?.remakeTips.length && (
        <>
          <h3 className="mt-6 font-semibold">复刻时要保留</h3>
          <div className="mt-2 flex flex-wrap gap-2">
            {r.remakeTips.map((k) => (
              <span key={k} className="rounded-full bg-[#3291ff]/10 px-3 py-1 text-[13px] text-[#1f6fd1]">
                {k}
              </span>
            ))}
          </div>
        </>
      )}

      {!!r?.brands?.length && (
        <>
          <h3 className="mt-6 font-semibold">原片里的品牌和商标</h3>
          <p className="mt-1 text-[13px] text-black/55">复刻时不要带上别人的品牌。提示词已经要求不出现品牌标志，生成后再检查一下。</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {r.brands.map((b) => (
              <span key={b.name} className="rounded-full bg-[#f5a623]/14 px-3 py-1 text-[13px] text-[#8a5a00]">
                {b.name} · 镜头 {b.shots.join('、')}
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  )
}
