import { HugeiconsIcon } from '@hugeicons/react'
import { SentIcon, Undo02Icon } from '@hugeicons/core-free-icons'
import { useEffect, useRef, useState } from 'react'
import { GlassButton } from '@/components/liquid-glass'
import { api, type ChatMsg } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import type { Ctx } from '@/pages/Workspace'

const SUGGEST = ['换掉所有人物', '场景都改成下雨的晚上', '风格改成日系清新', '台词改得更口语']

const show = (v: unknown) => (Array.isArray(v) ? `${v.length} 个` : v === null || v === undefined || v === '' ? '空' : String(v))

export function Assistant({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight, behavior: 'smooth' })
  }, [project.chat.length, sending])

  const send = async (msg = text) => {
    if (!msg.trim() || sending) return
    setSending(true)
    setText('')
    const p = await attempt(() => api.ask(project.id, msg))
    if (p) ctx.apply(p)
    else setText(msg)
    setSending(false)
  }
  const decide = async (m: ChatMsg, d: 'apply' | 'dismiss') => {
    const p = await attempt(() => api.decide(project.id, m.id, d), d === 'apply' ? '已应用' : undefined)
    if (p) ctx.apply(p)
  }

  return (
    <section className="panel grid min-h-0 grid-rows-[auto_minmax(0,1fr)_auto]">
      <header className="flex items-start justify-between gap-2 border-b border-black/5 px-5 pt-4 pb-3">
        <div>
          <h2 className="font-semibold">助手</h2>
          <p className="text-[12px] text-black/50">打字说要怎么改，它帮你改好所有镜头</p>
        </div>
        {project.canUndo && (
          <GlassButton
            size="sm"
            material="tinted"
            className="bg-black/[0.04]"
            icon={<HugeiconsIcon icon={Undo02Icon} />}
            iconPosition="start"
            onClick={async () => {
              const p = await attempt(() => api.undo(project.id), '已撤销')
              if (p) ctx.apply(p)
            }}
          >
            撤销
          </GlassButton>
        )}
      </header>

      <div ref={list} className="flex min-h-0 flex-col gap-3 overflow-auto px-4 py-4">
        {project.chat.length === 0 && (
          <div className="self-start rounded-[18px] rounded-bl-md bg-white px-3.5 py-2.5 text-[13px] leading-relaxed">
            {project.mode === 'remake' ? '想换成什么人、什么场景？直接告诉我，我把每个镜头都改好，你确认了才生效。' : '想改剧情、人物或台词？直接告诉我，你确认了才生效。'}
          </div>
        )}
        {project.chat.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="max-w-[88%] self-end rounded-[18px] rounded-br-md bg-ink px-3.5 py-2.5 text-[13px] whitespace-pre-wrap text-white">
              {m.text}
            </div>
          ) : (
            <div key={m.id} className={`max-w-[94%] self-start rounded-[18px] rounded-bl-md px-3.5 py-2.5 text-[13px] leading-relaxed ${m.error ? 'bg-bad/8 text-bad' : 'bg-white'}`}>
              <span className="whitespace-pre-wrap">{m.text}</span>
              {!!m.edits?.length && (
                <ul className="mt-2 grid gap-1.5">
                  {m.edits.slice(0, 8).map((e, k) => (
                    <li key={k} className="rounded-xl bg-black/[0.035] px-2.5 py-2 text-[12px]">
                      <div className="text-black/50">
                        {e.label} · {FIELD[e.field] ?? e.field}
                      </div>
                      <div>
                        <s className="text-black/40">{show(e.from)}</s>
                        <span className="mx-1 text-black/30">→</span>
                        <span className="rounded bg-[#3291ff]/12 px-1">{show(e.value)}</span>
                      </div>
                    </li>
                  ))}
                  {m.edits.length > 8 && <li className="px-1 text-[12px] text-black/50">还有 {m.edits.length - 8} 处</li>}
                </ul>
              )}
              {!!m.edits?.length && !m.applied && !m.dismissed && (
                <div className="mt-3 flex gap-2">
                  <GlassButton size="sm" material="tinted" className="bg-ink text-white" onClick={() => decide(m, 'apply')}>
                    应用这 {m.edits.length} 处修改
                  </GlassButton>
                  <GlassButton size="sm" material="tinted" className="bg-black/[0.05]" onClick={() => decide(m, 'dismiss')}>
                    不要
                  </GlassButton>
                </div>
              )}
              {m.applied && <div className="mt-2 text-[12px] text-ok">已应用</div>}
              {m.dismissed && <div className="mt-2 text-[12px] text-black/40">没有应用</div>}
            </div>
          ),
        )}
        {sending && <div className="self-start rounded-[18px] rounded-bl-md bg-white px-3.5 py-2.5 text-[13px] text-black/50">想一想…</div>}
      </div>

      <footer className="grid gap-2.5 border-t border-black/5 p-4">
        <div className="flex flex-wrap gap-1.5">
          {SUGGEST.map((s) => (
            <button key={s} type="button" disabled={sending} onClick={() => send(s)} className="rounded-full bg-black/[0.045] px-2.5 py-1 text-[12px] text-black/65 hover:bg-black/[0.08] disabled:opacity-40">
              {s}
            </button>
          ))}
        </div>
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            send()
          }}
        >
          <textarea
            className="textarea max-h-32 min-h-11 flex-1 rounded-[22px] py-2.5 text-[14px]"
            rows={1}
            value={text}
            placeholder="比如：结尾加一句反转台词"
            aria-label="对助手说"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                send()
              }
            }}
          />
          <GlassButton type="submit" material="tinted" className="w-11 shrink-0 !px-0 bg-ink text-white" disabled={sending || !text.trim()} icon={<HugeiconsIcon icon={SentIcon} />} aria-label="发送" />
        </form>
        <p className="text-[11px] text-black/40">助手不会自动出图/出视频；对话会联网调用文字模型并按厂商计费（未纳入生成预算）</p>
      </footer>
    </section>
  )
}

const FIELD: Record<string, string> = {
  shotSize: '景别',
  camera: '运镜',
  action: '画面',
  emotion: '情绪',
  lighting: '光线',
  dialogue: '台词',
  onScreenText: '画面文字',
  sceneId: '场景',
  castIds: '出场人物',
  name: '名字',
  look: '样子',
  style: '风格',
}
