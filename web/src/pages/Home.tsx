import { HugeiconsIcon } from '@hugeicons/react'
import { Delete02Icon, Upload04Icon } from '@hugeicons/core-free-icons'
import { useRef, useState } from 'react'
import { GlassActionButton, GlassButton, GlassTabs } from '@/components/liquid-glass'
import { GlassInput } from '@/components/liquid-glass/glass-input'
import { toast } from '@/components/liquid-glass/glass-toast'
import { TopBar } from '@/components/TopBar'
import { api, fileUrl, upload, type ProjectSummary } from '@/lib/api'
import { attempt, useProjects, useSettings } from '@/lib/hooks'
import { DemoBanner } from '@/components/QuickConnect'
import { go } from '@/lib/nav'
import { cn } from '@/lib/utils'

export function MainNav({ value }: { value: 'home' | 'settings' }) {
  return (
    <GlassTabs
      aria-label="页面"
      value={value}
      onValueChange={(v) => go(v === 'settings' ? '/settings' : '/')}
      options={[
        { value: 'home', label: '项目' },
        { value: 'settings', label: '模型设置' },
      ]}
    />
  )
}

/** 首页项目状态：给新手看的说法 */
const STAGE: Record<string, { label: string; hint: string; dot: string; live?: boolean }> = {
  analyzing: { label: '拆解中', hint: '正在看懂这条视频，稍等一会儿', dot: 'bg-busy', live: true },
  failed: { label: '拆解没完成', hint: '点开看原因，可以重试', dot: 'bg-bad' },
  ready: { label: '待生成', hint: '写好要换的，就能一键出片', dot: 'bg-black/25' },
  generating: { label: '生成中', hint: '好了会自动合成成片', dot: 'bg-busy', live: true },
  composing: { label: '合成中', hint: '马上就好', dot: 'bg-busy', live: true },
  final: { label: '已出片', hint: '可以下载了', dot: 'bg-ok' },
}

export function Home() {
  const { list, refresh } = useProjects()
  const { settings } = useSettings()
  const covers = (list ?? []).filter((p) => p.cover).slice(0, 5)
  return (
    <div className="flex min-h-full flex-col">
      <TopBar center={<MainNav value="home" />} />
      <main className="mx-auto w-full max-w-[1180px] px-6 pt-6 pb-16">
        <h1 className="text-[34px] font-semibold tracking-tight">今天复刻哪条？</h1>
        <p className="mt-1 text-[15px] text-black/55">丢进一条爆款，或者写一句想法。人物、场景、台词都能换。</p>
        {!!settings?.mockSlots?.length && (
          <div className="mt-5">
            <DemoBanner slots={settings.mockSlots} />
          </div>
        )}
        <div className="mt-7 grid grid-cols-[1.1fr_1fr] gap-4">
          <UploadCard covers={covers} />
          <OriginalCard />
        </div>
        <Recent list={list} onChange={refresh} />
      </main>
    </div>
  )
}

function UploadCard({ covers }: { covers: ProjectSummary[] }) {
  const input = useRef<HTMLInputElement>(null)
  const [progress, setProgress] = useState<number | null>(null)
  const [over, setOver] = useState(false)

  const start = async (file?: File | null) => {
    if (!file) return
    if (!file.type.startsWith('video/') && !/\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)) return toast.error('请选择视频文件（mp4、mov 等）')
    if (file.size > 1024 * 1024 * 1024) return toast.error('视频超过 1GB，先压缩或剪短再传')
    setProgress(0)
    try {
      const r = await upload<{ id: string }>('/api/projects/upload', file, 'POST', setProgress)
      go(`/p/${r.id}`)
    } catch (e) {
      toast.error((e as Error).message)
      setProgress(null)
    }
  }

  return (
    <section className="panel flex flex-col gap-4 p-5">
      <div>
        <h2 className="text-lg font-semibold">复刻一条爆款</h2>
        <p className="mt-1 text-sm text-black/55">自动看懂它为什么火，换成你的人和场景，一键出片。</p>
        <p className="mt-1 text-[12px] text-black/45">非模拟模式下，上传后拆解画面、总结与听台词会联网调用厂商模型并按厂商计费，未纳入图片/视频生成预算。</p>
      </div>
      <div
        className={cn('relative isolate flex min-h-[300px] flex-1 items-center justify-center overflow-hidden rounded-[20px] transition-shadow', over && 'shadow-[0_0_0_3px_#3291ff]')}
        onDragOver={(e) => {
          e.preventDefault()
          setOver(true)
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault()
          setOver(false)
          start(e.dataTransfer.files[0])
        }}
      >
        {covers.length >= 3 ? (
          <div className="absolute inset-0 -z-10 grid gap-1" style={{ gridTemplateColumns: `repeat(${covers.length}, 1fr)` }}>
            {covers.map((c) => (
              <img key={c.id} src={fileUrl(c.id, c.cover)} alt="" className="h-full w-full object-cover" />
            ))}
          </div>
        ) : (
          <div className="absolute inset-0 -z-10 bg-[radial-gradient(80%_90%_at_15%_20%,#ffb88a_0%,transparent_60%),radial-gradient(70%_80%_at_85%_30%,#8ab8ff_0%,transparent_60%),radial-gradient(80%_70%_at_50%_100%,#c9a3ff_0%,transparent_60%),#f1e9e3]" />
        )}
        <div className="absolute inset-0 -z-10 bg-gradient-to-t from-black/60 via-black/10 to-black/5" />
        {progress === null ? (
          <GlassButton size="xl" icon={<HugeiconsIcon icon={Upload04Icon} />} iconPosition="start" onClick={() => input.current?.click()}>
            选择视频
          </GlassButton>
        ) : (
          <div className="w-64 text-center text-white">
            <div className="text-[15px] font-medium">{progress < 1 ? `正在上传 ${Math.round(progress * 100)}%` : '上传好了，正在打开'}</div>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/30">
              <div className="h-full rounded-full bg-white" style={{ width: `${progress * 100}%` }} />
            </div>
          </div>
        )}
        <span className="absolute inset-x-0 bottom-4 text-center text-[13px] text-white/90">或直接拖到这里 · mp4、mov，建议 3 分钟以内</span>
        <input ref={input} type="file" accept="video/*,.mp4,.mov,.webm,.mkv,.m4v" hidden onChange={(e) => start(e.target.files?.[0])} />
      </div>
    </section>
  )
}

function OriginalCard() {
  const [idea, setIdea] = useState('')
  const [length, setLength] = useState('30')
  const [ratio, setRatio] = useState('9:16')
  const [style, setStyle] = useState('')
  return (
    <section className="panel flex flex-col gap-4 p-5">
      <div>
        <h2 className="text-lg font-semibold">从一句话开始</h2>
        <p className="mt-1 text-sm text-black/55">没有参考视频也行。写一句想法或贴剧本，自动写好剧本、人物和场景。</p>
      </div>
      <textarea
        className="textarea min-h-[132px] text-[15px]"
        value={idea}
        onChange={(e) => setIdea(e.target.value)}
        placeholder="比如：合租的室友总是偷吃我的零食，我决定在蛋糕里放芥末整他，结果那天是他的生日……"
        aria-label="想法或剧本"
      />
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-black/55">时长</span>
        <GlassTabs aria-label="时长" value={length} onValueChange={setLength} options={[{ value: '15', label: '15 秒' }, { value: '30', label: '30 秒' }, { value: '60', label: '60 秒' }]} />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-black/55">画面</span>
        <GlassTabs aria-label="画面比例" value={ratio} onValueChange={setRatio} options={[{ value: '9:16', label: '竖屏' }, { value: '16:9', label: '横屏' }, { value: '1:1', label: '方形' }]} />
      </div>
      <div className="flex items-center justify-between gap-3">
        <span className="text-sm text-black/55">风格</span>
        <GlassInput material="tinted" className="w-[18rem] bg-white" placeholder="可不填，如 电影感、日系清新" value={style} onValueChange={(v: string) => setStyle(v)} clearLabel="清空" />
      </div>
      <div className="mt-auto flex items-center justify-between gap-3">
        <p className="text-[12px] leading-snug text-black/45">非模拟模式下，写剧本会联网调用对话模型并按厂商计费，未纳入图片/视频生成预算。</p>
        <GlassActionButton
          material="tinted"
          size="lg"
          className="bg-ink text-white"
          pendingLabel="正在创建"
          onAction={async () => {
            if (idea.trim().length < 4) throw new Error('先写几句想法')
            const r = await api.createOriginal({ idea, targetSeconds: Number(length), ratio, style })
            go(`/p/${r.id}`)
          }}
          onActionError={(e) => toast.error((e as Error).message)}
        >
          写剧本
        </GlassActionButton>
      </div>
    </section>
  )
}

function Recent({ list, onChange }: { list: ProjectSummary[] | null; onChange: () => void }) {
  if (!list) return null
  return (
    <section className="mt-10">
      <div className="flex items-baseline justify-between">
        <h2 className="text-lg font-semibold">最近的项目</h2>
        <span className="text-sm text-black/45">共 {list.length} 个</span>
      </div>
      {list.length === 0 ? (
        <p className="mt-3 rounded-[24px] border border-dashed border-black/12 px-6 py-10 text-center text-sm text-black/50">还没有项目。上面选一条视频，或者写一句想法开始。</p>
      ) : (
        <div className="mt-3 grid gap-2">
          {list.map((p) => {
            const st = STAGE[p.stage ?? (p.job ? 'analyzing' : p.hasFinal ? 'final' : 'ready')]
            return (
              <div key={p.id} className="panel grid grid-cols-[48px_minmax(0,1fr)_64px_220px_96px_40px] items-center gap-5 px-4 py-3">
                <button onClick={() => go(`/p/${p.id}`)} className="contents text-left">
                  {p.cover ? <img src={fileUrl(p.id, p.cover)} alt="" className="h-16 w-12 rounded-xl object-cover" /> : <span className="h-16 w-12 rounded-xl bg-black/6" />}
                  <span className="min-w-0">
                    <span className="block truncate font-medium" title={p.title}>{p.title}</span>
                    <span className="text-[13px] text-black/50">{st.hint}</span>
                  </span>
                </button>
                <span className={cn('justify-self-start rounded-full px-2.5 py-0.5 text-[12px] font-medium', p.mode === 'remake' ? 'bg-[#3291ff]/12 text-[#1f6fd1]' : 'bg-black/[0.06] text-black/70')}>
                  {p.mode === 'remake' ? '复刻' : '原创'}
                </span>
                <span className="grid gap-1.5">
                  <span className="flex items-center gap-2 text-[13px]">
                    <span className={cn('size-2 rounded-full', st.dot, st.live && 'animate-pulse')} />
                    {st.label}
                  </span>
                  {p.job && (
                    <span className="block h-1.5 overflow-hidden rounded-full bg-black/8">
                      <span className="block h-full rounded-full bg-busy" style={{ width: `${Math.round((p.job.progress ?? 0) * 100)}%` }} />
                    </span>
                  )}
                </span>
                <span className="text-right text-[13px] text-black/45">{ago(p.updatedAt)}</span>
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="w-8 !px-0 bg-black/[0.04]"
                  icon={<HugeiconsIcon icon={Delete02Icon} />}
                  aria-label={`删除 ${p.title}`}
                  onClick={async () => {
                    if (!confirm(`删除“${p.title}”？里面生成的视频也会一起删掉，不能恢复。`)) return
                    await attempt(() => api.deleteProject(p.id), '已删除')
                    onChange()
                  }}
                />
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function ago(iso: string) {
  const d = (Date.now() - new Date(iso).getTime()) / 1000
  if (d < 60) return '刚刚'
  if (d < 3600) return `${Math.floor(d / 60)} 分钟前`
  if (d < 86400) return `${Math.floor(d / 3600)} 小时前`
  if (d < 172800) return '昨天'
  return new Date(iso).toLocaleDateString('zh-CN')
}
