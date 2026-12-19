import { GlassSlideToConfirm } from '@/components/liquid-glass'
import { toast } from '@/components/liquid-glass/glass-toast'
import { GlassDialog, GlassDialogClose, GlassDialogContent, GlassDialogDescription, GlassDialogFooter, GlassDialogTitle } from '@/components/liquid-glass/glass-dialog'
import { api, fileUrl, fmtMoney, type Project, type Quote } from '@/lib/api'

/** 花钱前的报价：列出每一项、合计和今天的额度，滑到底才提交 */
export function QuoteDialog({ project, quote, onClose, onDone, autoCompose = false }: { project: Project; quote: Quote | null; onClose: () => void; onDone: () => void; autoCompose?: boolean }) {
  const shots = quote?.items.filter((i) => i.kind === 'shot') ?? []
  const parts = quote?.items.filter((i) => i.kind === 'part') ?? []
  const images = quote?.items.filter((i) => i.kind === 'cast' || i.kind === 'scene') ?? []
  const frames = quote?.items.filter((i) => i.kind === 'frame') ?? []
  const solo = frames.filter((i) => i.standalone)
  const title = parts.length
    ? parts.length === 1 && parts[0].label === '整条视频' ? '生成整条视频' : `生成 ${parts.length} 段视频`
    : shots.length && images.length ? `生成 ${shots.length} 个镜头和 ${images.length} 张图` : shots.length ? `生成 ${shots.length} 个镜头` : solo.length && !images.length ? `画 ${solo.length} 张首帧` : `生成 ${images.length + solo.length} 张图`
  const thumb = (id: string, kind: string) => {
    if (kind === 'part') {
      const pt = project.parts.find((x) => x.id === id)
      const s = project.shots.find((x) => x.id === pt?.shotIds[0])
      return fileUrl(project.id, s?.keyframe || pt?.versions.at(-1)?.thumb)
    }
    if (kind === 'shot' || kind === 'frame') {
      const s = project.shots.find((x) => x.id === id)
      return fileUrl(project.id, s?.keyframe || s?.versions.at(-1)?.thumb)
    }
    const list = kind === 'cast' ? project.cast : project.scenes
    const it = list.find((x) => x.id === id)
    return fileUrl(project.id, it?.image || it?.originalImage)
  }
  const over = quote?.budget.over
  return (
    <GlassDialog open={!!quote} onOpenChange={(o) => !o && onClose()}>
      <GlassDialogContent className="w-[min(32rem,calc(100%-2rem))]">
        {quote && (
          <>
            <GlassDialogTitle>{title}</GlassDialogTitle>
            <GlassDialogDescription>
              {quote.model ? `用 ${quote.model.provider} · ${quote.model.model}${quote.model.motion ? (parts.length ? '，参考原片的分镜节奏、运镜和动作' : '，每个镜头都参考原片的运镜和动作') : ''}。` : solo.length && !images.length ? '' : '按“模型设置”里选的出图模型生成。'}
              {parts.length > 0 && ` 几个镜头写进一段描述，一次生成，镜头之间自动切换。`}
              {parts.length > 0 && frames.length > 0 && ' 这个模型要先画开头的首帧，用出图模型画，画过的下次直接复用。'}
              {shots.length > 0 && frames.length > 0 && ` 这个模型要先画首帧：${frames.length} 张首帧图用出图模型画，画过的下次重拍直接复用。`}
              {!shots.length && !parts.length && solo.length > 0 && '首帧用“出图”模型画，画好先看看，满意了再生成视频。'}
            </GlassDialogDescription>
            {!!quote.warnings?.length && (
              <ul className="grid gap-1.5 rounded-2xl bg-[#f5a623]/12 px-4 py-3 text-[13px] leading-relaxed text-[#8a5a00]">
                {quote.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            )}
            <ul className="grid max-h-[40vh] gap-1 overflow-auto">
              {quote.items.map((it) => (
                <li key={it.kind + it.id} className="flex items-center gap-3 px-1 py-1.5">
                  {thumb(it.id, it.kind) ? (
                    <img src={thumb(it.id, it.kind)} alt="" className="h-11 w-[25px] rounded-md object-cover" />
                  ) : (
                    <span className="h-11 w-[25px] rounded-md bg-black/8" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-[14px]">
                    {it.label}
                    {it.sub && <span className="text-black/45"> · {it.sub}</span>}
                  </span>
                  {it.seconds && <span className="tnum text-[13px] text-black/50">{it.seconds} 秒</span>}
                  <span className="tnum w-24 text-right text-[14px] font-medium">{it.unpriced ? '没填单价' : `${it.amount} ${it.unit}`}</span>
                </li>
              ))}
            </ul>
            <div className="flex items-baseline justify-between border-t border-black/8 pt-3">
              <span className="text-[13px] text-black/55">
                {quote.budget.limit > 0 ? `今天已花 ${quote.budget.spent} / ${quote.budget.limit} ${quote.budget.unit}` : `今天已花 ${quote.budget.spent} ${quote.budget.unit}`}
              </span>
              <span className="tnum text-lg font-semibold">合计 {fmtMoney(quote.totals)}</span>
            </div>
            {quote.unpriced && <p className="text-[12px] text-black/55">有模型没填单价，按 0 计算。可以在“模型设置”里填上，报价才准。</p>}
            {!quote.unpriced && quote.items.some((i) => !i.live && i.amount > 0) && <p className="text-[12px] text-black/45">按厂商公布的单价估算，实际扣费以厂商账单为准。</p>}
            {over ? (
              <p className="rounded-2xl bg-bad/10 px-4 py-3 text-[13px] text-bad">超过今天的花费上限。去“模型设置”调高上限，或者明天再生成。</p>
            ) : (
              <GlassSlideToConfirm
                size="lg"
                fillClassName="bg-ink text-white"
                onConfirm={async () => {
                  const r = await api.generate(project.id, quote.quoteId, autoCompose)
                  toast.success(parts.length ? (autoCompose ? '已开始生成，好了会自动合成成片' : '已开始生成，好了会自动出现') : r.queued ? `已开始生成 ${r.queued} 个镜头` : r.frames && !r.images ? `已开始画 ${r.frames} 张首帧` : `已开始生成 ${r.images + (r.frames || 0)} 张图`)
                  onDone()
                }}
                onConfirmError={(e) => toast.error((e as Error).message)}
                pendingLabel="正在提交"
                successLabel="已开始生成"
              >
                滑到底，开始生成
              </GlassSlideToConfirm>
            )}
            <GlassDialogFooter>
              <GlassDialogClose>先不生成</GlassDialogClose>
            </GlassDialogFooter>
          </>
        )}
      </GlassDialogContent>
    </GlassDialog>
  )
}
