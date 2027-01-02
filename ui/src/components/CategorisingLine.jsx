import { useLayoutEffect, useRef } from 'react'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { progressWords } from '../lib/categorising.js'
import { useCategorising } from '../lib/useCategorising.js'
import { count } from '../lib/plural.js'
import ProgressBar from './ProgressBar.jsx'
import { Card } from './ui'
import { cx } from './ui/cx.js'

const AWAY = "Unomic isn't answering. This goes on when it is back."

// The one large line that says categorising is at work, how far it is and how long it may
// take. `note` is what it means for the page it is on. Nothing is drawn while nothing runs,
// so a page can hold it at all times. The card in the corner stays away while it is here.
// `hold` keeps it in its place, with the last count, on the page that watches the run from
// start to end: after the last transaction, and while the app does not answer.
export default function CategorisingLine({ note, hold = false, className }) {
  const { holdLine, away = false } = useAnnotationJob() ?? {}
  const now = useCategorising()
  const last = useRef(null)
  if (now) last.current = now
  // The count as it was, without a time left that no longer holds.
  const run = now ?? (hold && last.current ? { ...last.current, left: null, slow: false } : null)
  const { entries } = useAddQueue()
  const here = run !== null
  useLayoutEffect(() => (here ? holdLine?.() : undefined), [here, holdLine])
  if (!here) return null

  const toCome = entries.filter(e => e.status === 'ready' || e.status === 'uploading').length
  const { title, aside } = progressWords(run)
  const sub = [aside, toCome > 0 && `${count(toCome, 'more file')} to come.`, away ? AWAY : note].filter(Boolean).join(' ')
  return (
    <Card as="section" aria-label="Categorising" className={cx('space-y-3', className)}>
      <div>
        <p className="num text-balance text-[1.375rem] font-medium leading-snug tracking-[-0.015em] text-ink max-nav:text-lg">{title}</p>
        {sub && <p className="mt-0.5 text-muted">{sub}</p>}
      </div>
      <ProgressBar label="Categorising your transactions" done={run.done} total={run.behind ? 0 : run.total} className="h-2" />
    </Card>
  )
}
