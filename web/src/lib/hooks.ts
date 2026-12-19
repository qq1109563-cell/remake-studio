import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from '@/components/liquid-glass/glass-toast'
import { api, type Project, type ProjectSummary, type Settings, type Status } from './api'

/** 项目数据：有后台任务时每 1.5 秒刷新，没有时每 8 秒 */
export function useProject(id: string) {
  const [project, setProject] = useState<Project | null>(null)
  const [error, setError] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)

  const busy = (p: Project | null) =>
    !!p && (p.job?.status === 'running' || !!p.adapting || p.parts?.some((x) => x.status === 'running') || p.shots.some((s) => s.status === 'running' || s.frameJob?.status === 'running' || s.frameJob?.status === 'queued') || [...p.cast, ...p.scenes].some((c) => c.imageJob?.status === 'running'))

  const refresh = useCallback(async () => {
    try {
      const p = await api.project(id)
      setProject(p)
      setError(null)
      return p
    } catch (e) {
      setError((e as Error).message)
      return null
    }
  }, [id])

  useEffect(() => {
    let alive = true
    const loop = async () => {
      const p = await refresh()
      if (!alive) return
      timer.current = window.setTimeout(loop, busy(p) ? 1500 : 8000)
    }
    loop()
    return () => {
      alive = false
      clearTimeout(timer.current)
    }
  }, [refresh])

  /** 改动后立即用服务返回的新项目，同时让轮询加速一次 */
  const apply = useCallback((p: Project) => setProject(p), [])
  return { project, error, refresh, apply }
}

export function useProjects() {
  const [list, setList] = useState<ProjectSummary[] | null>(null)
  const refresh = useCallback(() => api.projects().then(setList).catch((e) => toast.error((e as Error).message)), [])
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 5000)
    return () => clearInterval(t)
  }, [refresh])
  return { list, refresh }
}

export function useStatus() {
  const [status, setStatus] = useState<Status | null>(null)
  useEffect(() => {
    const load = () => api.status().then(setStatus).catch(() => {})
    load()
    const t = setInterval(load, 10000)
    return () => clearInterval(t)
  }, [])
  return status
}

export function useSettings() {
  const [settings, setSettings] = useState<Settings | null>(null)
  const refresh = useCallback(() => api.settings().then(setSettings).catch((e) => toast.error((e as Error).message)), [])
  useEffect(() => {
    refresh()
  }, [refresh])
  return { settings, setSettings, refresh }
}

/** 包一层：出错弹提示，返回 undefined */
export async function attempt<T>(fn: () => Promise<T>, okMessage?: string): Promise<T | undefined> {
  try {
    const r = await fn()
    if (okMessage) toast.success(okMessage)
    return r
  } catch (e) {
    toast.error((e as Error).message)
    return undefined
  }
}
