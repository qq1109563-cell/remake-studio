import { useEffect, useState } from 'react'
import { GlassToaster } from '@/components/liquid-glass/glass-toast'
import { Home } from './pages/Home'
import { Settings } from './pages/Settings'
import { Workspace, type WorkspaceTab } from './pages/Workspace'

/** 极简 hash 路由：#/、#/settings、#/p/<项目>/<步骤> */
function useHash() {
  const [hash, setHash] = useState(() => location.hash.slice(1) || '/')
  useEffect(() => {
    const on = () => setHash(location.hash.slice(1) || '/')
    addEventListener('hashchange', on)
    return () => removeEventListener('hashchange', on)
  }, [])
  return hash
}

export function App() {
  const hash = useHash()
  const parts = hash.split('?')[0].split('/').filter(Boolean)
  let page
  if (parts[0] === 'settings') page = <Settings />
  else if (parts[0] === 'p' && parts[1]) page = <Workspace key={parts[1]} id={parts[1]} tab={(parts[2] as WorkspaceTab) || 'simple'} />
  else page = <Home />
  return (
    <>
      {page}
      <GlassToaster title="通知" labels={{ less: '收起', clear: '清空' }} />
    </>
  )
}
