import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api.js'
import { modelInUse } from '../lib/aiModels.js'

const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted pointer-coarse:py-3'

// Which model is about to read the statement, and whether it answers: said on the Add page
// before a file goes in.
export default function ModelLine() {
  const [cfg, setCfg] = useState(null)
  const [reach, setReach] = useState(null)

  const downloading = !!reach?.downloading
  useEffect(() => {
    if (!downloading) return undefined
    const again = setInterval(() => api.get('/config/llm/reach').then(setReach, () => {}), 5000)
    return () => clearInterval(again)
  }, [downloading])

  useEffect(() => {
    let stale = false
    // A quiet read: with no answer there is nothing true to say.
    api.get('/config/llm').then(c => { if (!stale) setCfg(c) }, () => {})
    api.get('/config/llm/reach').then(r => { if (!stale) setReach(r) }, () => {})
    return () => { stale = true }
  }, [])

  if (!cfg?.llm_provider) return null
  const change = <Link to="/settings/categorising" aria-label="Change the AI model" className={LINK}>Change</Link>
  if (cfg.llm_provider === 'none') {
    return <p className="text-sm text-muted">No AI model is used, only rules and remembered payees. The rest is left for you. {change}</p>
  }
  const { name, where } = modelInUse(cfg)
  if (reach?.ok === false) {
    return <p role="status" className="text-sm text-warning">{name} can&apos;t be used right now. {reach.detail} {change}</p>
  }
  if (downloading) {
    return <p role="status" className="text-sm text-muted"><span className="text-ink">{name}</span> is downloading. Your statement is categorised when it is ready. {change}</p>
  }
  return <p className="text-sm text-muted">Categorised by <span className="text-ink">{name}</span>, {where}. {change}</p>
}
