import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { earlierModel } from '../lib/annotationSummary.js'
import { milestone } from '../lib/categorising.js'
import { useCategorising } from '../lib/useCategorising.js'
import { count } from '../lib/plural.js'

// Set once it was said that similar transactions could not be matched, until they were again.
const TOLD = 'unomic:matching-failed-told'

// What is said about categorising wherever the person is: once when it is done, until it is
// closed or overtaken (the person may be away from the screen), with what to do next, and to a
// screen reader how far it is, a few times on the way.
export default function CategorisingNews() {
  const run = useCategorising()
  const ended = useAnnotationJob()?.ended
  const { entries } = useAddQueue()
  const toast = useToast()
  const navigate = useNavigate()
  const { pathname, state } = useLocation()
  const said = useRef(0)
  const toCome = entries.some(e => e.status === 'ready' || e.status === 'uploading')

  // The message about the last run makes way for the next one, and "done" for Check itself.
  // What went wrong has a key of its own, as opening Check does not answer it.
  const running = run !== null
  useEffect(() => {
    if (!running) return
    toast.clear('categorising')
    toast.clear('categorising-stopped')
  }, [running, toast])
  useEffect(() => { if (pathname === '/check') toast.clear('categorising') }, [pathname, toast])

  useEffect(() => {
    if (!ended || ended.id === said.current) return
    said.current = ended.id
    if (!ended.failed && !ended.matchingFailed) localStorage.removeItem(TOLD)
    if (!ended.shown) return
    // More files are on their way in: it is not done yet.
    if (toCome) return
    // The adding screen says how its own files went, and so does the month it opens.
    if ((pathname === '/add' && entries.length > 0) || state?.added?.categorised) return
    const open = (label, to) => ({ label, onClick: () => navigate(to) })
    if (ended.failed) {
      toast('Categorising stopped before it was done. Use Categorise again on Statements.', 'error',
        { duration: 0, key: 'categorising-stopped', action: pathname === '/statements' ? undefined : open('Open Statements', '/statements') })
      return
    }
    const switched = earlierModel(ended.earlier)
    if (switched || ended.stopped) {
      const again = ended.earlier?.model_changed === 'other'
      const said = [
        switched,
        again && 'Use Categorise again on Statements.',
        ended.stopped && 'Your AI model stopped answering, so what it had not reached was left for you.',
      ]
      const [label, to] = ended.stopped ? ['Check the model', '/settings/categorising']
        : again ? ['Open Statements', '/statements'] : ['Check them', '/check']
      toast(said.filter(Boolean).join(' '), 'info',
        { duration: 0, key: 'categorising-stopped', action: pathname === to ? undefined : open(label, to) })
      return
    }
    api.get('/annotations/review-queue/counts').catch(() => null).then(counts => {
      const left = counts ? (counts.unsorted ?? 0) + (counts.guesses ?? 0) : null
      const next = left === null ? '' : left ? ` ${count(left, 'transaction')} to check.` : ' Nothing is left to check.'
      // Check shows them, and the month has its own way there.
      const there = pathname === '/check' || pathname.startsWith('/month')
      const unmatched = ended.matchingFailed && !localStorage.getItem(TOLD)
      if (unmatched) localStorage.setItem(TOLD, '1')
      toast(`Categorising is done.${next}${unmatched ? ' Similar transactions could not be matched this time.' : ''}`, 'success', {
        duration: 0, key: 'categorising', action: left && !there ? open(left === 1 ? 'Check it' : 'Check them', '/check') : undefined,
      })
    })
  }, [ended, pathname, state, entries.length, toCome, toast, navigate])

  return <p aria-live="polite" className="sr-only">{milestone(run)}</p>
}
