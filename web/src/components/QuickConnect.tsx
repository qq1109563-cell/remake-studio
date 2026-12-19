import { HugeiconsIcon } from '@hugeicons/react'
import { Alert02Icon, CheckmarkCircle02Icon, Settings02Icon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { GlassButton } from '@/components/liquid-glass'
import { GlassDialog, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, type Settings } from '@/lib/api'
import { go } from '@/lib/nav'
import { cn } from '@/lib/utils'

const KIND = { vision: '看画面', chat: '写字', image: '出图', video: '出视频' } as Record<string, string>
const TILES: { type: string; title: string; note: string }[] = [
  { type: 'minimax', title: 'MiniMax（海螺）', note: '一个 Key 全搞定，能拿原片当参考，复刻最像' },
  { type: 'dashscope', title: '阿里云百炼', note: '一个 Key 全搞定：通义千问 + 万相' },
  { type: 'kling', title: '可灵', note: '只管出视频和出图，看画面、写字要另接' },
]

/** 演示模式提示：还有步骤用的是模拟模型 */
export function DemoBanner({ slots, compact, hideAction }: { slots: string[]; compact?: boolean; hideAction?: boolean }) {
  if (!slots.length) return null
  const video = slots.includes('video')
  return (
    <div className={cn('flex items-center gap-3 rounded-[18px] bg-[#f5a623]/14 px-4 py-3 text-[13px] leading-relaxed text-[#8a5a00]', compact && 'py-2.5')}>
      <HugeiconsIcon icon={Alert02Icon} size={18} className="shrink-0" />
      <span className="flex-1">
        {compact
          ? `演示模式：${video ? '出来的是占位视频，' : '有步骤用的是模拟模型，'}不是真的`
          : `现在是演示模式：${slots.map((k) => KIND[k]).join('、')}用的是模拟模型，${video ? '出来的是占位视频，' : ''}不花钱也不是真的。接一个真模型就能正式用（选一家、粘贴 Key）。`}
      </span>
      {!hideAction && <GlassButton size="sm" material="tinted" className="shrink-0 bg-white text-ink" icon={<HugeiconsIcon icon={Settings02Icon} />} iconPosition="start" onClick={() => go('/settings')}>
        去接模型
      </GlassButton>}
    </div>
  )
}

/** 设置页顶部：选一家、填 Key，自动配好每一步 */
export function QuickConnect({ settings, onChange, onAdvanced }: { settings: Settings; onChange: (s: Settings) => void; onAdvanced: () => void }) {
  const [open, setOpen] = useState<string | null>(null)
  const connected = (type: string) => settings.providers.some((p) => p.type === type && Object.entries(p.config).some(([k, v]) => /key/i.test(k) && v))
  return (
    <section className="panel p-6">
      <h2 className="text-lg font-semibold">接入模型</h2>
      <p className="mt-1 text-[13px] text-black/55">选一家，粘贴 Key，每一步自动配好。下面“每一步用哪个”会跟着变，也可以再手动改。</p>
      <div className="mt-4 grid grid-cols-4 gap-3">
        {TILES.map((t) => (
          <button
            key={t.type}
            type="button"
            onClick={() => setOpen(t.type)}
            className="grid content-start gap-1 rounded-[20px] border border-black/8 bg-white/80 p-4 text-left transition-colors outline-none hover:bg-white focus-visible:outline-2 focus-visible:outline-[#3291FF]"
          >
            <span className="flex items-center justify-between gap-2 font-medium">
              {t.title}
              {connected(t.type) && <span className="rounded-full bg-ok/12 px-2 py-0.5 text-[11px] font-normal text-ok">已接入</span>}
            </span>
            <span className="text-[12px] leading-snug text-black/50">{t.note}</span>
          </button>
        ))}
        <button
          type="button"
          onClick={onAdvanced}
          className="grid content-start gap-1 rounded-[20px] border border-dashed border-black/15 p-4 text-left text-black/60 outline-none hover:bg-white/50 focus-visible:outline-2 focus-visible:outline-[#3291FF]"
        >
          <span className="font-medium">其他</span>
          <span className="text-[12px] leading-snug text-black/45">中转站、火山方舟、即梦、DeepSeek、自己部署的接口</span>
        </button>
      </div>
      {open && <QuickDialog type={open} settings={settings} onClose={() => setOpen(null)} onChange={onChange} />}
    </section>
  )
}

const inputCls = 'h-11 w-full rounded-full bg-current/8 px-4 text-[14px] outline-none placeholder:opacity-50 focus-visible:outline-2 focus-visible:outline-[#3291FF]'

function QuickDialog({ type, settings, onClose, onChange }: { type: string; settings: Settings; onClose: () => void; onChange: (s: Settings) => void }) {
  const def = settings.providerTypes[type]
  const help = settings.quick?.[type]
  const keyFields = def.fields.filter((f) => /key/i.test(f.key))
  const [cfg, setCfg] = useState<Record<string, string>>({})
  const kinds = def.kinds.filter((k) => KIND[k])
  const [use, setUse] = useState<string[]>(kinds)
  const [busy, setBusy] = useState(false)
  const [tests, setTests] = useState<{ slot: string; model: string; ok: boolean; message: string }[] | null>(null)

  const submit = async () => {
    setBusy(true)
    try {
      const r = await api.quickConnect({ type, config: cfg, use })
      setTests(r.tests)
      onChange(r.settings)
      if (r.tests.every((t) => t.ok)) toast.success('接好了')
    } catch (e) {
      toast.error((e as Error).message)
    }
    setBusy(false)
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && onClose()}>
      <GlassDialogContent className="w-[min(32rem,calc(100%-2rem))]">
        <GlassDialogTitle>接入{def.label.replace(/（.*）$/, '')}</GlassDialogTitle>
        <GlassDialogDescription>
          {help?.help}
          {help?.url && (
            <>
              {' '}
              <a className="text-[#1f6fd1] underline-offset-2 hover:underline" href={help.url} target="_blank" rel="noreferrer">
                打开网站
              </a>
            </>
          )}
        </GlassDialogDescription>

        {!tests ? (
          <div className="grid gap-4">
            {keyFields.map((f) => (
              <label key={f.key} className="grid gap-1.5">
                <span className="text-[13px] font-medium">{f.label}</span>
                <input className={inputCls} type="password" autoComplete="off" value={cfg[f.key] ?? ''} placeholder="粘贴到这里" onChange={(e) => setCfg({ ...cfg, [f.key]: e.target.value })} />
              </label>
            ))}
            <div className="grid gap-1.5">
              <span className="text-[13px] font-medium">用它来</span>
              <div className="flex flex-wrap gap-2">
                {kinds.map((k) => {
                  const on = use.includes(k)
                  return (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setUse(on ? use.filter((x) => x !== k) : [...use, k])}
                      className={cn('h-9 rounded-full px-4 text-[13px] transition-colors outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]', on ? 'bg-ink text-white' : 'bg-black/[0.05] text-black/60 hover:bg-black/[0.09]')}
                    >
                      {KIND[k]}
                    </button>
                  )
                })}
              </div>
              <span className="text-[12px] text-black/50">勾上的步骤都会改用它。保存后会联网测一下连接，对话测试只发一句很短的话并按厂商计费（未纳入图片/视频生成预算）。</span>
            </div>
          </div>
        ) : (
          <ul className="grid gap-2">
            {tests.length > 1 && tests.every((t) => !t.ok && t.message === tests[0].message) ? (
              <li className="flex items-start gap-2.5 text-[13px] leading-relaxed">
                <HugeiconsIcon icon={Alert02Icon} size={18} className="mt-0.5 shrink-0 text-bad" />
                <span className="text-bad">{tests[0].message}</span>
              </li>
            ) : tests.map((t) => (
              <li key={t.slot} className="flex items-start gap-2.5 text-[13px] leading-relaxed">
                <HugeiconsIcon icon={t.ok ? CheckmarkCircle02Icon : Alert02Icon} size={18} className={cn('mt-0.5 shrink-0', t.ok ? 'text-ok' : 'text-bad')} />
                <span>
                  <b className="font-medium">{KIND[t.slot]}</b>（{t.model}）：<span className={t.ok ? 'text-black/60' : 'text-bad'}>{t.message}</span>
                </span>
              </li>
            ))}
            {tests.some((t) => !t.ok) && <li className="text-[12px] text-black/50">没通过的步骤没有切换，还用原来的模型。改好再试一次就行。</li>}
          </ul>
        )}

        <GlassDialogFooter>
          {!tests ? (
            <>
              <GlassButton size="lg" material="tinted" className="bg-white" onClick={onClose}>
                取消
              </GlassButton>
              <GlassButton size="lg" material="tinted" className="bg-ink text-white" disabled={busy || !use.length || keyFields.some((f) => !cfg[f.key]?.trim())} onClick={submit}>
                {busy ? '正在保存并测试…' : '保存并测试'}
              </GlassButton>
            </>
          ) : (
            <>
              {tests.some((t) => !t.ok) && (
                <GlassButton size="lg" material="tinted" className="bg-white" onClick={() => setTests(null)}>
                  改一下再试
                </GlassButton>
              )}
              <GlassButton size="lg" material="tinted" className="bg-ink text-white" onClick={onClose}>
                完成
              </GlassButton>
            </>
          )}
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  )
}
