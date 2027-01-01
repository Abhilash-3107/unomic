import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { milestone } from '../lib/categorising.js'
import { useCategorising } from '../lib/useCategorising.js'
import { count } from '../lib/plural.js'

// Long enough to read and act on: it comes while the person is doing something else.
const DONE_MS = 10_000

// What is said about categorising wherever the person is: once when it is done, with what to do
// next, and to a screen reader how far it is, a few times on the way.
export default function CategorisingNews() {
  const run = useCategorising()
  const ended = useAnnotationJob()?.ended
  const { entries } = useAddQueue()
  const toast = useToast()
  const navigate = useNavigate()
  const { pathname, state } = useLocation()
  const said = useRef(0)
  const toCome = entries.some(e => e.status === 'ready' || e.status === 'uploading')

  useEffect(() => {
    if (!ended?.shown || ended.id === said.current) return
    said.current = ended.id
    // More files are on their way in: it is not done yet.
    if (toCome) return
    // The adding screen says how its own files went, and so does the month it opens.
    if ((pathname === '/add' && entries.length > 0) || state?.added?.categorised) return
    const open = (label, to) => ({ label, onClick: () => navigate(to) })
    if (ended.failed) {
      toast('Categorising stopped before it was done. Use Categorise again on Statements.', 'error',
        { duration: 0, key: 'categorising', action: pathname === '/statements' ? undefined : open('Open Statements', '/statements') })
      return
    }
    if (ended.stopped) {
      toast('Your AI model stopped answering, so what it had not reached was left for you.', 'info',
        { duration: 0, key: 'categorising', action: open('Check the model', '/settings/categorising') })
      return
    }
    api.get('/annotations/review-queue/counts').catch(() => null).then(counts => {
      const left = counts ? (counts.unsorted ?? 0) + (counts.guesses ?? 0) : null
      const next = left === null ? '' : left ? ` ${count(left, 'transaction')} to check.` : ' Nothing is left to check.'
      // Check shows them, and the month has its own way there.
      const there = pathname === '/check' || pathname.startsWith('/month')
      toast(`Categorising is done.${next}`, 'success', {
        duration: DONE_MS, key: 'categorising', action: left && !there ? open(left === 1 ? 'Check it' : 'Check them', '/check') : undefined,
      })
    })
  }, [ended, pathname, state, entries.length, toCome, toast, navigate])

  return <p aria-live="polite" className="sr-only">{milestone(run)}</p>
}
