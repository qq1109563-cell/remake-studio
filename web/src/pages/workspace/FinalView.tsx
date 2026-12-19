import { HugeiconsIcon } from '@hugeicons/react'
import { Download04Icon } from '@hugeicons/core-free-icons'
import { useState } from 'react'
import { GlassActionButton, GlassButton } from '@/components/liquid-glass'
import { Switch } from '@/components/liquid-glass/controls/Switch'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, fileUrl } from '@/lib/api'
import { go } from '@/lib/nav'
import type { Ctx } from '../Workspace'

export function FinalView({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  const [subs, setSubs] = useState(true)
  const canAudio = project.mode === 'remake' && !!project.source?.file
  const [origAudio, setOrigAudio] = useState(project.final?.originalAudio ?? false)
  const dialogueChanged = project.mode === 'remake' && project.shots.some((s) => (s.dialogue || '').trim() !== (s.transcript || '').trim())
  const composing = project.job?.type === 'compose' && project.job.status === 'running'
  const composeFailed = project.job?.type === 'compose' && project.job.status === 'failed'
  const ready = !project.missingText
  const vertical = (project.output.ratio || '9:16').startsWith('9') || project.output.ratio === '3:4'
  return (
    <section className="panel grid min-h-0 grid-cols-[minmax(0,1fr)_320px] gap-6 overflow-auto p-6">
      <div className="grid min-h-0 place-items-center rounded-[22px] bg-black/[0.04] p-4">
        {project.final ? (
          <video
            key={project.final.file}
            src={fileUrl(project.id, project.final.file)}
            controls
            playsInline
            className={vertical ? 'max-h-[64vh] rounded-[18px]' : 'max-h-[64vh] w-full rounded-[18px]'}
          />
        ) : (
          <p className="max-w-xs text-center text-sm text-black/50">
            {ready ? (project.genMode === 'whole' ? '视频生成好了，点右边“合成成片”加字幕。' : '镜头都生成好了，点右边“合成成片”。') : `${project.missingText}。生成好以后在这里合成。`}
          </p>
        )}
      </div>

      <div className="flex flex-col gap-5">
        <div>
          <h2 className="text-xl font-semibold">成片</h2>
          <p className="mt-1 text-[13px] text-black/55">按镜头顺序拼起来，每段裁到原来的时长，统一画面尺寸。{project.mode === 'remake' && '节奏和原片一致。'}</p>
        </div>
        <Switch checked={subs} onChange={setSubs} label="把台词做成字幕" description="烧进画面，另外再给一份 srt" color="#16181d" />
        {canAudio && (
          <Switch
            checked={origAudio}
            onChange={setOrigAudio}
            label="改用原片声音（按分段对齐）"
            description="默认保留生成视频自带声音（无声则保持无声）。开启后不会替换修改后的台词，原片配乐发布前请确认版权"
            color="#16181d"
          />
        )}
        {composing && (
          <div>
            <div className="text-[13px] text-black/60">{project.job?.message}</div>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-black/8">
              <div className="h-full w-1/2 animate-pulse rounded-full bg-busy" />
            </div>
          </div>
        )}
        {composeFailed && <p className="rounded-2xl bg-bad/8 px-4 py-3 text-[13px] text-bad">{project.job?.error}</p>}
        <GlassActionButton
          size="lg"
          material="tinted"
          className="bg-ink text-white"
          disabled={!ready || composing}
          resetKey={project.final?.file}
          pendingLabel="正在合成"
          onAction={async () => {
            let forceOriginalAudio = false
            if (origAudio && canAudio && dialogueChanged) {
              const ok = window.confirm('你修改了台词，使用原片声音不会把原台词替换成新台词。确定仍要使用原片声音合成吗？')
              if (!ok) return
              forceOriginalAudio = true
            }
            await api.compose(project.id, subs, origAudio, forceOriginalAudio)
            await ctx.refresh()
          }}
          onActionError={(e) => toast.error((e as Error).message)}
        >
          {project.final ? '重新合成' : '合成成片'}
        </GlassActionButton>
        {!ready && (
          <GlassButton size="lg" material="tinted" className="bg-white" onClick={() => go(`/p/${project.id}/shots`)}>
            去生成镜头
          </GlassButton>
        )}
        {project.final && (
          <div className="grid gap-2">
            <GlassButton size="lg" material="tinted" className="bg-white" icon={<HugeiconsIcon icon={Download04Icon} />} iconPosition="start" asChild>
              <a href={fileUrl(project.id, project.final.file)} download={`${project.title}.mp4`}>
                下载成片 mp4
              </a>
            </GlassButton>
            {project.final.srt && (
              <a className="text-center text-[13px] text-[#1f6fd1] underline-offset-2 hover:underline" href={fileUrl(project.id, project.final.srt)} download={`${project.title}.srt`}>
                下载字幕 srt
              </a>
            )}
            <p className="text-[12px] text-black/45">
              {Math.round(project.final.duration * 10) / 10} 秒 · 合成于 {new Date(project.final.createdAt).toLocaleString('zh-CN')}
              {project.final.audioNote ? ` · ${project.final.audioNote}` : ''}
            </p>
          </div>
        )}
        <p className="mt-auto text-[12px] leading-relaxed text-black/45">复刻只借结构，人物、台词和画面要换成你自己的；用真人照片要有本人同意。</p>
      </div>
    </section>
  )
}
