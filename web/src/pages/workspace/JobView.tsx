import { GlassButton } from '@/components/liquid-glass'
import { api } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import { go } from '@/lib/nav'
import type { Ctx } from '../Workspace'

const REMAKE_STEPS = ['读视频', '切镜头', '抽帧', '听台词', '看懂画面', '总结爆点']
/** 给新手看的说法（step 名是服务端发来的，不能改） */
const STEP_LABEL: Record<string, string> = { 读视频: '读取视频', 切镜头: '找出画面切换的地方', 抽帧: '截取关键画面', 听台词: '听台词', 看懂画面: '看懂每个画面', 总结爆点: '总结它为什么会火', 写分镜: '写剧本' }

/** 拆解 / 写分镜进行中或失败时的大面板 */
export function JobView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const job = project.job
  const failed = job?.status === 'failed'
  const steps = project.mode === 'remake' ? REMAKE_STEPS : ['写分镜']
  const cur = steps.indexOf(job?.step || '')
  return (
    <section className="panel grid min-h-0 place-items-center p-8">
      <div className="w-full max-w-md">
        <h2 className="text-xl font-semibold">{failed ? (project.mode === 'remake' ? '拆解没完成' : '分镜没写完') : project.mode === 'remake' ? '正在拆解这条视频' : '正在写分镜'}</h2>
        {failed && job?.step && <p className="mt-1 text-[12px] text-black/50">失败步骤：{STEP_LABEL[job.step] || job.step}（重试会复用已完成的步骤，保留已有镜头与修改）</p>}
        <p className={failed ? 'mt-2 text-[14px] text-bad' : 'mt-2 text-[14px] text-black/55'}>{failed ? job?.error : job?.message || '马上开始'}</p>
        {!failed && (
          <>
            <div className="mt-6 h-2 overflow-hidden rounded-full bg-black/8">
              <div className="h-full rounded-full bg-busy transition-[width] duration-700" style={{ width: `${Math.round((job?.progress ?? 0) * 100)}%` }} />
            </div>
            {steps.length > 1 && (
              <ol className="mt-5 grid gap-2">
                {steps.map((s, i) => (
                  <li key={s} className="flex items-center gap-3 text-[14px]">
                    <span className={i < cur ? 'size-2 rounded-full bg-ok' : i === cur ? 'size-2 animate-pulse rounded-full bg-busy' : 'size-2 rounded-full bg-black/15'} />
                    <span className={i <= cur ? '' : 'text-black/40'}>{STEP_LABEL[s] || s}</span>
                  </li>
                ))}
              </ol>
            )}
            <p className="mt-6 text-[12px] text-black/45">可以先去做别的，拆好了回来就能看到。</p>
          </>
        )}
        {failed && (
          <div className="mt-6 flex gap-2">
            <GlassButton
              size="lg"
              material="tinted"
              className="bg-ink text-white"
              onClick={async () => {
                await attempt(() => api.retry(project.id))
                ctx.refresh()
              }}
            >
              重试
            </GlassButton>
            <GlassButton size="lg" material="tinted" className="bg-white" onClick={() => go('/settings')}>
              检查模型设置
            </GlassButton>
          </div>
        )}
      </div>
    </section>
  )
}
