import { useLayoutEffect } from 'react'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { progressWords } from '../lib/categorising.js'
import { useCategorising } from '../lib/useCategorising.js'
import { count } from '../lib/plural.js'
import ProgressBar from './ProgressBar.jsx'
import { Card } from './ui'
import { cx } from './ui/cx.js'

// The one large line that says categorising is at work, how far it is and how long it may
// take. `note` is what it means for the page it is on. Nothing is drawn while nothing runs,
// so a page can hold it at all times. The card in the corner stays away while it is here.
// `hold` keeps it in its place on the page that watches the run from start to end.
export default function CategorisingLine({ note, hold = false, className }) {
  const jobs = useAnnotationJob()
  const holdLine = jobs?.holdLine
  const shown = useCategorising()
  const run = shown ?? (hold ? jobs?.run ?? null : null)
  const { entries } = useAddQueue()
  const here = run !== null || hold
  useLayoutEffect(() => (here ? holdLine?.() : undefined), [here, holdLine])
  if (!here) return null

  const toCome = entries.filter(e => e.status === 'ready' || e.status === 'uploading').length
  const { title, aside } = run ? progressWords(run) : { title: toCome ? 'Getting ready to categorise' : 'Finishing up', aside: null }
  const sub = [aside, toCome > 0 && `${count(toCome, 'more file')} to come.`, note].filter(Boolean).join(' ')
  return (
    <Card as="section" aria-label="Categorising" className={cx('space-y-3', className)}>
      <div>
        <p className="num text-balance text-[1.375rem] font-medium leading-snug tracking-[-0.015em] text-ink max-nav:text-lg">{title}</p>
        {sub && <p className="mt-0.5 text-muted">{sub}</p>}
      </div>
      <ProgressBar label="Categorising your transactions" done={run ? run.done : 1} total={run ? (run.behind ? 0 : run.total) : toCome ? 0 : 1} className="h-2" />
    </Card>
  )
}
