import type { ReactNode } from 'react'
import { useStatus } from '@/lib/hooks'
import { go } from '@/lib/nav'

/** 顶栏：左边名字，中间是这一屏的主控件，右边是花费和操作 */
export function TopBar({ title, center, right }: { title?: ReactNode; center?: ReactNode; right?: ReactNode }) {
  return (
    <header className="relative z-10 flex h-16 shrink-0 items-center gap-4 px-5">
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <button onClick={() => go('/')} className="flex shrink-0 items-center gap-2.5 rounded-full outline-none focus-visible:outline-2 focus-visible:outline-[#3291FF]">
          <Mark />
          <span className="text-[15px] font-semibold tracking-tight">复刻工坊 <small className="ml-1 text-[10px] font-normal text-black/40">0.1.2</small></span>
        </button>
        {title && (
          <>
            <span className="text-black/20">/</span>
            <span className="truncate text-[15px] text-black/70">{title}</span>
          </>
        )}
      </div>
      <div className="flex shrink-0 justify-center">{center}</div>
      <div className="flex flex-1 items-center justify-end gap-3">
        <Spend />
        {right}
      </div>
    </header>
  )
}

function Mark() {
  return (
    <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden>
      <rect x="1" y="4" width="15" height="18" rx="4" fill="#16181d" />
      <rect x="10" y="4" width="15" height="18" rx="4" fill="#3291ff" fillOpacity=".85" />
      <path d="M15.5 10.5v5l4-2.5z" fill="#fff" />
    </svg>
  )
}

function Spend() {
  const s = useStatus()
  if (!s) return null
  const { dailyLimit, unit } = s.budget
  return (
    <div className="hidden text-right leading-tight md:block">
      <div className="text-[11px] text-black/45">今天已花</div>
      <div className="tnum text-[13px] font-medium">
        {s.spentToday.toFixed(2)}
        <span className="text-black/35">{dailyLimit > 0 ? ` / ${dailyLimit} ${unit}` : ` ${unit}，不限`}</span>
      </div>
    </div>
  )
}
