import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useModelChosen } from '../contexts/ModelChosenContext.jsx'
import { Button } from './ui'

// Above every page while a statement added by an assistant waits for the person to choose
// which AI categorises, or none.
export default function WaitingForChoice() {
  const { chosen } = useModelChosen()
  const { months } = useLedger()
  const [waiting, setWaiting] = useState(0)

  useEffect(() => {
    if (chosen !== false) return undefined
    let stale = false
    api.get('/annotations/jobs').then(jobs => {
      if (!stale) setWaiting(jobs.filter(j => j.kind === 'annotate' && j.status === 'queued').length)
    }, () => {})
    return () => { stale = true }
  }, [chosen, months])

  if (chosen !== false || !waiting) return null
  return (
    <div role="status" className="flex items-center justify-between gap-3 sm:justify-center border-b border-rule bg-surface px-4 py-2 text-sm text-ink">
      <span>{waiting === 1 ? 'Your statement is' : 'Your statements are'} waiting to be categorised until you choose which AI to use.</span>
      <Button as={Link} size="sm" to="/welcome/ai" className="shrink-0">Choose</Button>
    </div>
  )
}
