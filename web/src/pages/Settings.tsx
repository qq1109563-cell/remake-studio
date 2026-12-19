import { HugeiconsIcon } from '@hugeicons/react'
import { PlusSignIcon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState } from 'react'
import { GlassButton, GlassTabs } from '@/components/liquid-glass'
import { RangeSlider } from '@/components/liquid-glass/controls/RangeSlider'
import { Switch } from '@/components/liquid-glass/controls/Switch'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import { toast } from '@/components/liquid-glass/glass-toast'
import { ProviderDialog } from '@/components/ProviderDialog'
import { DemoBanner, QuickConnect } from '@/components/QuickConnect'
import { TopBar } from '@/components/TopBar'
import { api, type ProviderDef, type Settings as S } from '@/lib/api'
import { attempt, useSettings } from '@/lib/hooks'
import { cn } from '@/lib/utils'
import { MainNav } from './Home'

export function Settings() {
  const { settings, setSettings } = useSettings()
  const [editing, setEditing] = useState<ProviderDef | 'new' | null>(null)
  return (
    <div className="relative isolate min-h-full">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-[520px] bg-[radial-gradient(60%_80%_at_20%_0%,#dbe8ff_0%,transparent_70%),radial-gradient(50%_70%_at_85%_10%,#ffe9d6_0%,transparent_70%)]" />
      <TopBar center={<MainNav value="settings" />} />
      <main className="mx-auto grid w-full max-w-[1180px] gap-8 px-6 pt-6 pb-16">
        <div>
          <h1 className="text-[34px] font-semibold tracking-tight">模型设置</h1>
          <p className="mt-1 text-[15px] text-black/55">接一家模型就能开始用。每一步用哪个，也可以自己再选。</p>
        </div>
        {!settings ? (
          <p className="text-sm text-black/50">正在读取…</p>
        ) : (
          <>
            <DemoBanner slots={settings.mockSlots ?? []} hideAction />
            <QuickConnect settings={settings} onChange={setSettings} onAdvanced={() => setEditing('new')} />
            <section>
              <h2 className="mb-3 text-lg font-semibold">每一步用哪个</h2>
              <Slots settings={settings} onChange={setSettings} />
            </section>
            <section>
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-semibold">已接入</h2>
                <GlassButton size="lg" material="tinted" className="bg-ink text-white" icon={<HugeiconsIcon icon={PlusSignIcon} />} iconPosition="start" onClick={() => setEditing('new')}>
                  接入新模型
                </GlassButton>
              </div>
              <div className="mt-4 grid grid-cols-3 gap-3">
                {settings.providers.map((p) => (
                  <ProviderCard key={p.id} settings={settings} p={p} onEdit={() => setEditing(p)} />
                ))}
                <button onClick={() => setEditing('new')} className="grid min-h-[180px] place-items-center rounded-[24px] border border-dashed border-black/15 text-center text-black/55 hover:bg-white/50">
                  <span>
                    <HugeiconsIcon icon={PlusSignIcon} className="mx-auto mb-1" />
                    接入新模型
                    <span className="mt-1 block text-[12px] text-black/40">火山方舟 · OpenAI 兼容 · 即梦 · 自定义接口</span>
                  </span>
                </button>
              </div>
            </section>
            <General settings={settings} onChange={setSettings} />
          </>
        )}
      </main>
      {settings && editing && (
        <ProviderDialog
          settings={settings}
          provider={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(s) => {
            setSettings(s)
            setEditing(null)
          }}
        />
      )}
    </div>
  )
}

function Slots({ settings, onChange }: { settings: S; onChange: (s: S) => void }) {
  const [results, setResults] = useState<Record<string, { ok: boolean; message: string } | 'testing'>>({})
  return (
    <section className="panel divide-y divide-black/5">
      {settings.slotDefs.map((slot) => {
        const options = settings.providers.flatMap((p) =>
          p.models.filter((m) => m.kinds.includes(slot.key)).map((m) => ({ value: `${p.id}::${m.id}`, label: `${p.name} · ${m.label || m.id}` })),
        )
        if (slot.key === 'asr') options.unshift({ value: '', label: '不接（台词自己填）' })
        const cur = settings.slots[slot.key]
        const value = cur?.provider ? `${cur.provider}::${cur.model}` : ''
        const r = results[slot.key]
        return (
          <div key={slot.key} className="grid grid-cols-[120px_minmax(0,1fr)_320px_170px] items-center gap-5 px-6 py-3">
            <div className="font-semibold">{slot.label}</div>
            <div className="text-[13px] text-black/50">{slot.hint}</div>
            <GlassSelect
              label={<span className="sr-only">{slot.label}用的模型</span>}
              className="w-full"
              value={options.some((o) => o.value === value) ? value : null}
              placeholder={slot.key === 'asr' ? '未选（台词自己填）' : options.length ? '选一个模型' : '先在下面接入能做这一步的模型'}
              options={options.length ? options : [{ value: '__none', label: '没有可用的模型', disabled: true }]}
              onValueChange={async (v) => {
                const [provider, model] = (v || '').split('::')
                const s = await attempt(() => api.saveGeneral({ slots: { [slot.key]: { provider: provider || '', model: model || '' } } }))
                if (s) onChange(s)
                setResults((x) => ({ ...x, [slot.key]: undefined as never }))
              }}
            />
            <div className="flex items-center gap-2 text-[13px]">
              {cur?.provider ? (
                r === 'testing' ? (
                  <span className="text-black/50">测试中…</span>
                ) : r ? (
                  <span className={cn('line-clamp-2', r.ok ? 'text-ok' : 'text-bad')} title={r.message}>
                    {r.ok ? '连接正常' : r.message}
                  </span>
                ) : (
                  <GlassButton
                    size="sm"
                    material="tinted"
                    className="bg-white"
                    onClick={async () => {
                      setResults((x) => ({ ...x, [slot.key]: 'testing' }))
                      const t = await api.testProvider(cur.provider, cur.model, slot.key).catch((e) => ({ ok: false, message: (e as Error).message }))
                      setResults((x) => ({ ...x, [slot.key]: t }))
                    }}
                  >
                    测试连接
                  </GlassButton>
                )
              ) : (
                <span className="text-black/40">{slot.key === 'asr' ? '未选 · 台词自己填' : '没选'}</span>
              )}
            </div>
          </div>
        )
      })}
    </section>
  )
}

function ProviderCard({ settings, p, onEdit }: { settings: S; p: ProviderDef; onEdit: () => void }) {
  const type = settings.providerTypes[p.type]
  const isJimeng = p.type === 'jimeng'
  const [jm, setJm] = useState<Awaited<ReturnType<typeof api.jimengStatus>> | null>(null)
  const loadJm = () => api.jimengStatus(p.id).then(setJm).catch((e) => setJm({ installed: false, loggedIn: false, text: (e as Error).message }))
  useEffect(() => {
    if (isJimeng) loadJm()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isJimeng, p.id])
  const poll = useRef<number | undefined>(undefined)
  useEffect(() => () => clearInterval(poll.current), [])

  const rows: [string, string][] = []
  if (p.config.baseUrl) rows.push(['地址', p.config.baseUrl.replace(/^https?:\/\//, '')])
  if (p.config.submitUrl) rows.push(['地址', p.config.submitUrl.replace(/^https?:\/\//, '')])
  if (p.config.apiKey) rows.push(['Key', p.config.apiKey])
  if (isJimeng && jm) {
    const acc = jm.account as Record<string, unknown> | null | undefined
    const cr = jm.credits as Record<string, unknown> | null | undefined
    if (acc) rows.push(['账号', String(acc.nickname ?? acc.name ?? acc.user_name ?? acc.userId ?? '已登录')])
    if (cr) rows.push(['积分', String(cr.balance ?? cr.total ?? cr.credits ?? JSON.stringify(cr).slice(0, 30))])
  }
  const state = isJimeng ? (jm ? (jm.loggedIn ? '已登录' : jm.installed ? '没登录' : '没找到 CLI') : '检查中') : p.type === 'mock' ? '不花钱' : p.config.apiKey || p.config.submitUrl ? '已填写' : '没填 Key'
  const ok = isJimeng ? !!jm?.loggedIn : p.type === 'mock' || !!(p.config.apiKey || p.config.submitUrl)

  return (
    <article className="panel flex flex-col gap-3 p-5">
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="truncate font-semibold">{p.name}</h3>
          <div className="text-[12px] text-black/45">{type?.label}</div>
        </div>
        <span className="flex shrink-0 items-center gap-1.5 text-[12px] text-black/60">
          <span className={cn('size-1.5 rounded-full', ok ? 'bg-ok' : 'bg-black/25')} />
          {state}
        </span>
      </header>
      {p.type === 'mock' && <p className="text-[13px] text-black/55">用占位图和占位视频把流程跑通，演示和培训用。</p>}
      {rows.length > 0 && (
        <dl className="m-0 grid grid-cols-[40px_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-black/45">{k}</dt>
              <dd className="m-0 truncate">{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {p.models.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {p.models.slice(0, 6).map((m) => (
            <span key={m.id} className="rounded-full bg-black/[0.045] px-2.5 py-0.5 text-[12px]">
              {m.label || m.id}
              {m.price > 0 && ` · ${m.price} 元/${settings.priceUnits[m.priceUnit]?.replace('每', '') ?? ''}`}
            </span>
          ))}
          {p.models.length > 6 && <span className="text-[12px] text-black/45">等 {p.models.length} 个</span>}
        </div>
      )}
      {isJimeng && jm && !jm.loggedIn && <p className="text-[12px] text-black/50">{jm.installed ? '点“登录即梦”，在打开的网页里授权。' : jm.text}</p>}
      {p.type !== 'mock' && (
        <div className="mt-auto flex flex-wrap gap-2 pt-1">
          {isJimeng && (
            jm?.loggedIn ? (
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-black/[0.05]"
                onClick={async () => {
                  if (!confirm('退出这个即梦账号？退出后要重新授权才能用。')) return
                  await attempt(() => api.jimengLogout(p.id), '已退出')
                  loadJm()
                }}
              >
                退出登录
              </GlassButton>
            ) : (
              <GlassButton
                size="sm"
                material="tinted"
                className="bg-ink text-white"
                disabled={!jm?.installed}
                onClick={async () => {
                  const r = await attempt(() => api.jimengLogin(p.id))
                  if (!r) return
                  if (r.url) window.open(r.url, '_blank', 'noopener')
                  toast('在打开的网页里授权即梦', { description: '授权好了这里会自动变成“已登录”' })
                  clearInterval(poll.current)
                  let n = 0
                  poll.current = window.setInterval(async () => {
                    const s = await api.jimengStatus(p.id).catch(() => null)
                    if (s) setJm(s)
                    if (s?.loggedIn || ++n > 120) clearInterval(poll.current)
                  }, 5000)
                }}
              >
                登录即梦
              </GlassButton>
            )
          )}
          <GlassButton size="sm" material="tinted" className="bg-black/[0.05]" onClick={onEdit}>
            编辑
          </GlassButton>
        </div>
      )}
    </article>
  )
}

function General({ settings, onChange }: { settings: S; onChange: (s: S) => void }) {
  const [budget, setBudget] = useState(settings.budget.dailyLimit)
  const t = useRef<number | undefined>(undefined)
  const save = (b: object) => attempt(() => api.saveGeneral(b)).then((s) => s && onChange(s))
  return (
    <section className="panel grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-10 p-6">
      <div className="grid content-start gap-6">
        <div>
          <RangeSlider
            label={`每天最多花（${settings.budget.unit}，0 是不限）`}
            value={budget}
            min={0}
            max={1000}
            step={10}
            color="#16181d"
            onChange={(v) => {
              setBudget(v)
              clearTimeout(t.current)
              t.current = window.setTimeout(() => save({ budget: { dailyLimit: v } }), 600)
            }}
          />
          <p className="mt-2 text-[12px] text-black/45">仅约束图片/视频生成，到上限后当天不再提交新生成，第二天自动恢复。分析、写分镜、自动改写、助手、听台词及部分对话连接测试按厂商计费，未纳入此预算。即梦按积分计，单独显示。</p>
        </div>
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="text-[14px] font-medium">默认清晰度</div>
            <div className="text-[12px] text-black/45">越清晰越贵，可以先用 480p 出样片</div>
          </div>
          <GlassTabs
            aria-label="默认清晰度"
            value={settings.defaults.resolution}
            onValueChange={(v) => save({ defaults: { resolution: v } })}
            options={[
              { value: '480p', label: '480p' },
              { value: '720p', label: '720p' },
              { value: '1080p', label: '1080p' },
            ]}
          />
        </div>
      </div>
      <div className="grid content-start gap-5">
        <Switch checked={settings.defaults.useOriginalMotion} onChange={(v) => save({ defaults: { useOriginalMotion: v } })} label="复刻时用原片做动作参考" description="模型支持时，把原镜头作为运镜和动作参考，复刻更像" color="#16181d" />
        <Switch checked label="每次生成前先报价" description="一直开着：显示要花多少，滑动确认后才提交" color="#16181d" disabled />
      </div>
    </section>
  )
}
