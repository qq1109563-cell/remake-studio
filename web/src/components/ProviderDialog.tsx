import { HugeiconsIcon } from '@hugeicons/react'
import { Delete02Icon, PlusSignIcon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { GlassButton } from '@/components/liquid-glass'
import { GlassDialog, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog'
import { GlassSelect } from '@/components/liquid-glass/glass-select'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, type Caps, type ModelDef, type ProviderDef, type Settings } from '@/lib/api'
import { cn } from '@/lib/utils'

const KIND_LABEL: Record<string, string> = { vision: '看图', chat: '写字', image: '出图', video: '出视频', asr: '听台词' }
const VIDEO_CAPS: Caps = { minDuration: 4, maxDuration: 15, maxImageRefs: 9, maxVideoRefs: 3, firstFrame: false }

/** 服务端给的现成模型清单（可灵、百炼、MiniMax 等）补成完整的 ModelDef */
const fill = (list: Partial<ModelDef>[]): ModelDef[] => list.map((x) => ({ id: x.id ?? '', label: x.label ?? '', kinds: x.kinds ?? ['chat'], price: x.price ?? 0, refPrice: x.refPrice ?? 0, priceUnit: x.priceUnit ?? 'call', caps: x.caps }))

function starterModels(type: string, settings?: Settings): ModelDef[] {
  const given = settings?.providerTypes[type]?.starter
  if (given?.length) return fill(given)
  const m = (label: string, kinds: string[], priceUnit = 'call', caps?: Caps): ModelDef => ({ id: '', label, kinds, price: 0, priceUnit, caps })
  if (type === 'ark') return [m('豆包视觉', ['vision', 'chat']), m('Seedream 出图', ['image'], 'image'), m('Seedance 出视频', ['video'], 'second', { ...VIDEO_CAPS, firstFrame: true })]
  if (type === 'openai') return [m('', ['chat', 'vision'])]
  if (type === 'jimeng') return [{ id: 'transcribe', label: '即梦转写', kinds: ['asr'], price: 0, priceUnit: 'minute' }]
  if (type === 'custom-video') return [m('', ['video'], 'second', { ...VIDEO_CAPS, maxImageRefs: 1, maxVideoRefs: 0, refMode: 'firstFrame' })]
  if (type === 'custom-image') return [m('', ['image'], 'image')]
  return []
}

const input = 'h-11 w-full rounded-full bg-current/8 px-4 text-[14px] outline-none placeholder:opacity-50 focus-visible:outline-2 focus-visible:outline-[#3291FF]'

export function ProviderDialog({ settings, provider, onClose, onSaved }: { settings: Settings; provider: ProviderDef | null; onClose: () => void; onSaved: (s: Settings) => void }) {
  const types = Object.entries(settings.providerTypes).filter(([k]) => k !== 'mock')
  const [type, setType] = useState(provider?.type ?? 'ark')
  const def = settings.providerTypes[type]
  const [name, setName] = useState(provider?.name ?? '')
  const [config, setConfig] = useState<Record<string, string>>(() => {
    const c: Record<string, string> = {}
    for (const f of def.fields) c[f.key] = provider?.config[f.key] ?? f.default ?? ''
    return c
  })
  const [models, setModels] = useState<ModelDef[]>(provider?.models.length ? provider.models : starterModels(type, settings))
  const [saving, setSaving] = useState(false)
  const [remote, setRemote] = useState<{ id: string; label: string }[] | null>(null)

  const switchType = (t: string) => {
    setType(t)
    const c: Record<string, string> = {}
    for (const f of settings.providerTypes[t].fields) c[f.key] = f.default ?? ''
    setConfig(c)
    setModels(starterModels(t, settings))
    setName('')
  }
  /** 常用厂商：一键填好接口地址、名字和模型（Key 还是要自己填） */
  const usePreset = (pr: { name: string; config: Record<string, string>; models: Partial<ModelDef>[] }) => {
    setConfig((c) => ({ ...c, ...pr.config }))
    setName(pr.name)
    setModels(fill(pr.models))
  }
  const setModel = (i: number, patch: Partial<ModelDef>) => setModels((ms) => ms.map((m, k) => (k === i ? { ...m, ...patch } : m)))

  const save = async () => {
    setSaving(true)
    try {
      const r = await api.saveProvider({ id: provider?.id, type, name: name || def.label, config, models })
      toast.success('已保存')
      onSaved(r.settings)
    } catch (e) {
      toast.error((e as Error).message)
    }
    setSaving(false)
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && onClose()}>
      <GlassDialogContent className="provider-dialog-pane w-[min(46rem,calc(100%-2rem))]">
        <div className="shrink-0">
          <GlassDialogTitle>{provider ? `编辑 ${provider.name}` : '接入新模型'}</GlassDialogTitle>
          <GlassDialogDescription className="mt-1">{def.desc}</GlassDialogDescription>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
          <div className="grid gap-4 pb-1">
          {!provider && <GlassSelect label="类型" className="w-full" value={type} onValueChange={(v) => v && switchType(v)} options={types.map(([k, t]) => ({ value: k, label: t.label }))} />}
          <label className="grid gap-1.5">
            <span className="text-[13px] font-medium">名字</span>
            <input className={input} value={name} placeholder={def.label} onChange={(e) => setName(e.target.value)} />
          </label>
          {!provider && !!def.presets?.length && (
            <div className="grid gap-1.5">
              <span className="text-[13px] font-medium">常用厂商</span>
              <div className="flex flex-wrap gap-2">
                {def.presets.map((pr) => (
                  <GlassButton key={pr.name} size="sm" material="tinted" className={cn('bg-white', name === pr.name && 'bg-ink text-white')} onClick={() => usePreset(pr)}>
                    {pr.name}
                  </GlassButton>
                ))}
              </div>
              <span className="text-[12px] text-black/50">点一下自动填好地址和模型，Key 还要自己填。模型会更新换代，可以点下面的“从接口读取”。</span>
            </div>
          )}
          {def.fields.map((f) =>
            f.options ? (
              <div key={f.key} className="grid gap-1.5">
                <GlassSelect label={f.label} className="w-full" value={config[f.key] || f.default || f.options[0].value} onValueChange={(v) => v && setConfig({ ...config, [f.key]: v })} options={f.options} />
                {f.hint && <span className="text-[12px] text-black/50">{f.hint}</span>}
              </div>
            ) : (
            <label key={f.key} className="grid gap-1.5">
              <span className="text-[13px] font-medium">{f.label}</span>
              {f.multiline ? (
                <textarea className="min-h-[72px] rounded-[18px] bg-current/8 px-4 py-2.5 font-mono text-[12px] outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]" value={config[f.key] ?? ''} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
              ) : (
                <input
                  className={input}
                  type={f.secret ? 'password' : 'text'}
                  autoComplete="off"
                  value={config[f.key] ?? ''}
                  placeholder={f.placeholder}
                  onFocus={(e) => f.secret && e.target.value.startsWith('••••') && setConfig({ ...config, [f.key]: '' })}
                  onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}
                />
              )}
              {f.hint && <span className="text-[12px] text-black/50">{f.hint}</span>}
            </label>
            ),
          )}

          <div className="mt-2 flex items-center justify-between">
            <span className="text-[14px] font-semibold">模型</span>
            <div className="flex gap-2">
              {type === 'jimeng' && provider && (
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-white"
                  onClick={async () => {
                    try {
                      const r = await api.jimengModels(provider.id)
                      const have = new Set(models.map((m) => m.id))
                      const add: ModelDef[] = [
                        ...r.video.filter((m) => !have.has(m.id)).map((m) => ({ id: m.id, label: m.label, kinds: ['video'], price: 0, priceUnit: 'second', caps: VIDEO_CAPS })),
                        ...r.image.filter((m) => !have.has(m.id)).map((m) => ({ id: m.id, label: m.label, kinds: ['image'], price: 0, priceUnit: 'image' })),
                      ]
                      setModels([...models, ...add])
                      toast.success(`读到 ${add.length} 个新模型`)
                    } catch (e) {
                      toast.error((e as Error).message)
                    }
                  }}
                >
                  从即梦读取模型
                </GlassButton>
              )}
              {(type === 'openai' || type === 'ark' || type === 'dashscope' || type === 'minimax') && provider && (
                <GlassButton
                  size="sm"
                  material="tinted"
                  className="bg-white"
                  onClick={async () => {
                    try {
                      setRemote((await api.remoteModels(provider.id)).models)
                    } catch (e) {
                      toast.error((e as Error).message)
                    }
                  }}
                >
                  从接口读取
                </GlassButton>
              )}
              <GlassButton size="sm" material="tinted" className="bg-white" icon={<HugeiconsIcon icon={PlusSignIcon} />} iconPosition="start" onClick={() => setModels([...models, { id: '', label: '', kinds: [def.kinds[0]], price: 0, priceUnit: 'call' }])}>
                加一个
              </GlassButton>
            </div>
          </div>
          {remote && (
            <div className="-mt-1 grid gap-2 rounded-[20px] bg-[#3291ff]/6 p-3">
              <span className="text-[12px] text-black/55">接口上有这些模型，点一下加进来：</span>
              <div className="flex flex-wrap gap-1.5">
                {remote.filter((r) => !models.some((m) => m.id === r.id)).map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className="h-8 rounded-full bg-white px-3 text-[12px] hover:bg-black/[0.04]"
                    onClick={() => setModels([...models.filter((m) => m.id), { id: r.id, label: r.id, ...guessKinds(r.id, def.kinds), price: 0 }])}
                  >
                    {r.id}
                  </button>
                ))}
              </div>
            </div>
          )}
          {type === 'jimeng' && !provider && <p className="-mt-2 text-[12px] text-black/50">先保存，登录即梦以后再点“编辑 → 从即梦读取模型”。</p>}
          {models.map((m, i) => (
            <div key={i} className="grid gap-2.5 rounded-[20px] bg-black/[0.035] p-3">
              <div className="grid grid-cols-[1.2fr_1fr_32px] gap-2">
                <input className={input} value={m.id} placeholder="模型 ID（厂商控制台里查）" onChange={(e) => setModel(i, { id: e.target.value })} />
                <input className={input} value={m.label} placeholder="显示名" onChange={(e) => setModel(i, { label: e.target.value })} />
                <GlassButton size="sm" material="tinted" className="w-8 self-center !px-0 bg-white" icon={<HugeiconsIcon icon={Delete02Icon} />} aria-label="删掉这个模型" onClick={() => setModels(models.filter((_, k) => k !== i))} />
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[12px] text-black/50">能做</span>
                {def.kinds.map((k) => {
                  const on = m.kinds.includes(k)
                  return (
                    <button
                      key={k}
                      type="button"
                      aria-pressed={on}
                      onClick={() => setModel(i, { kinds: on ? m.kinds.filter((x) => x !== k) : [...m.kinds, k], caps: k === 'video' && !on ? m.caps ?? VIDEO_CAPS : m.caps })}
                      className={cn('h-8 rounded-full px-3 text-[12px]', on ? 'bg-ink text-white' : 'bg-white text-black/60')}
                    >
                      {KIND_LABEL[k]}
                    </button>
                  )
                })}
                <span className="ml-auto text-[12px] text-black/50">单价</span>
                <input className="h-8 w-20 rounded-full bg-white px-3 text-[13px] outline-none" inputMode="decimal" value={m.price || ''} placeholder="0" onChange={(e) => setModel(i, { price: Number(e.target.value) || 0 })} />
                <select className="h-8 rounded-full bg-white px-2 text-[13px] outline-none" value={m.priceUnit} onChange={(e) => setModel(i, { priceUnit: e.target.value })}>
                  {Object.entries(settings.priceUnits).map(([k, v]) => (
                    <option key={k} value={k}>
                      元/{v.replace('每', '')}
                    </option>
                  ))}
                </select>
              </div>
              {m.kinds.includes('video') && !!m.refPrice && (
                <div className="flex items-center justify-end gap-2 text-[12px] text-black/50">
                  <span>原片当参考视频，另按每秒</span>
                  <input className="h-8 w-20 rounded-full bg-white px-3 text-[13px] text-black outline-none" inputMode="decimal" value={m.refPrice || ''} placeholder="0" onChange={(e) => setModel(i, { refPrice: Number(e.target.value) || 0 })} />
                  <span>元</span>
                </div>
              )}
              {m.kinds.includes('video') && (
                <div className="flex flex-wrap items-center gap-2 text-[12px] text-black/60">
                  <span>时长</span>
                  <Num v={m.caps?.minDuration} on={(v) => setModel(i, { caps: { ...(m.caps ?? VIDEO_CAPS), minDuration: v } })} />
                  <span>到</span>
                  <Num v={m.caps?.maxDuration} on={(v) => setModel(i, { caps: { ...(m.caps ?? VIDEO_CAPS), maxDuration: v } })} />
                  <span>秒 · 参考图最多</span>
                  <Num v={m.caps?.maxImageRefs} on={(v) => setModel(i, { caps: { ...(m.caps ?? VIDEO_CAPS), maxImageRefs: v } })} />
                  <span>张 · 参考视频最多</span>
                  <Num v={m.caps?.maxVideoRefs} on={(v) => setModel(i, { caps: { ...(m.caps ?? VIDEO_CAPS), maxVideoRefs: v } })} />
                  <span>段</span>
                  <label className="ml-1 flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={m.caps?.refMode === 'firstFrame'}
                      onChange={(e) => setModel(i, { caps: { ...(m.caps ?? VIDEO_CAPS), refMode: e.target.checked ? 'firstFrame' : 'refs' } })}
                    />
                    先画首帧再动起来（图生视频模型）
                  </label>
                </div>
              )}
            </div>
          ))}
          </div>
        </div>

        <GlassDialogFooter className="shrink-0 border-t border-black/6 pt-3">
          {provider && (
            <GlassButton
              material="tinted"
              className="mr-auto bg-bad/10 text-bad"
              onClick={async () => {
                if (!confirm(`删除“${provider.name}”？用到它的步骤会变成“没选”。`)) return
                try {
                  onSaved(await api.deleteProvider(provider.id))
                  toast.success('已删除')
                } catch (e) {
                  toast.error((e as Error).message)
                }
              }}
            >
              删除
            </GlassButton>
          )}
          <GlassButton material="tinted" className="bg-black/[0.05]" onClick={onClose}>
            取消
          </GlassButton>
          <GlassButton material="tinted" className="bg-ink text-white" disabled={saving} onClick={save}>
            {saving ? '正在保存' : '保存'}
          </GlassButton>
        </GlassDialogFooter>
      </GlassDialogContent>
    </GlassDialog>
  )
}

/** 按模型名猜它能做什么；猜错了用户可以再点 */
function guessKinds(id: string, allowed: string[]): { kinds: string[]; priceUnit: string; caps?: Caps } {
  const pick = (ks: string[]) => ks.filter((k) => allowed.includes(k))
  if (/image|seedream|dall-e|flux|wanx|imagen/i.test(id)) return { kinds: pick(['image']), priceUnit: 'image' }
  if (/seedance|video|kling|veo|sora|hailuo|vidu/i.test(id)) return { kinds: pick(['video']), priceUnit: 'second', caps: VIDEO_CAPS }
  if (/whisper|transcri|asr|paraformer/i.test(id)) return { kinds: pick(['asr']), priceUnit: 'minute' }
  return { kinds: pick(['chat', 'vision']), priceUnit: 'call' }
}

function Num({ v, on }: { v?: number; on: (v: number) => void }) {
  return <input className="h-8 w-12 rounded-full bg-white px-2 text-center text-[13px] outline-none" inputMode="numeric" value={v ?? ''} onChange={(e) => on(Number(e.target.value) || 0)} />
}
