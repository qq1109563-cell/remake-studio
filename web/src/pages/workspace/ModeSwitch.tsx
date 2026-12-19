import { GlassTabs } from '@/components/liquid-glass'
import { api } from '@/lib/api'
import { attempt } from '@/lib/hooks'
import type { Ctx } from '../Workspace'

/** 生成方式切换：整条一起生成（默认）/ 按镜头分开生成 */
export function ModeSwitch({ ctx }: { ctx: Ctx }) {
  const { project } = ctx
  return (
    <GlassTabs
      aria-label="生成方式"
      size="sm"
      value={project.genMode}
      onValueChange={async (v) => {
        const p = await attempt(() => api.patchProject(project.id, { output: { genMode: v as 'whole' | 'shots' } }))
        if (p) ctx.apply(p)
      }}
      options={[
        { value: 'whole', label: '整条一起生成' },
        { value: 'shots', label: '按镜头分开' },
      ]}
    />
  )
}
