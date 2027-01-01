import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { JobBusyError, getActiveAnnotationJobs, pollAnnotationJob, runAnnotationJob } from '../lib/api.js'
import { observe } from '../lib/categorising.js'

const AnnotationJobContext = createContext(null)

// How often the server is asked again after it stopped answering in the middle of a job.
const LOST_RETRY_MS = 3000

const isOver = job => job.status === 'completed' || job.status === 'failed'
// The server did not answer, as opposed to answering that something is wrong.
const noAnswer = error => !error?.status

// App-wide tracker for the running auto-annotate job (and the queue behind it).
// Pages start a job through startAnnotation and handle their own success/error
// side effects;
// the polled progress lives here so the floating card in Layout survives
// navigating between pages while the job runs.
//
// `job` is the one job at work, of any kind. `run` is the categorising as the person sees it:
// every statement at work or in line counted as one, with the time left (lib/useCategorising.js
// reads it). `ended` says how the last run went, for the one message about it.
export function AnnotationJobProvider({ children }) {
  const [job, setJob] = useState(null)
  const [run, setRun] = useState(null)
  const [ended, setEnded] = useState(null)
  // How many large lines are on the screen: the card in the corner makes way for them.
  const [lines, setLines] = useState(0)
  // Guards the mount re-attach from racing a locally started job.
  const attached = useRef(false)
  // The tracked job's kind, for a busy message that names what's running.
  const trackedKind = useRef(null)
  useEffect(() => { trackedKind.current = job?.kind ?? null }, [job])
  const mounted = useRef(true)

  // The run being put together: what each of its jobs has done, by id, and the pace.
  const runNow = useRef(null)
  const endings = useRef(0)

  // Jobs as the server just gave them. `polled` says this is a second look at them: a run still
  // at work by then is long enough to be shown, as is one found halfway after a reload.
  const note = useCallback((list, { polled = false } = {}) => {
    const ours = list.filter(j => j.kind === 'annotate' && j.id)
    if (!ours.length && !runNow.current) return
    const r = runNow.current ??= { jobs: new Map(), pace: null, shown: false, behind: null, failed: false, stopped: false }
    for (const { id, status, processed = 0, total = 0 } of ours) {
      // A job that failed is done with what it reached; the rest will not come.
      r.jobs.set(id, status === 'failed' ? { done: processed, total: processed } : { done: processed, total })
    }
    const at = list[0]
    r.behind = at && at.kind !== 'annotate' ? at.kind : null
    if (at && !isOver(at) && (polled || (at.kind === 'annotate' && at.processed > 0))) r.shown = true
    const sum = pick => [...r.jobs.values()].reduce((t, j) => t + j[pick], 0)
    const [done, total] = [sum('done'), sum('total')]
    r.pace = r.behind ? null : observe(r.pace, { done, total, now: performance.now() })
    setRun({ done, total, left: r.pace?.left ?? null, slow: r.pace?.slow ?? false, behind: r.behind, shown: r.shown })
  }, [])

  // `told`: whoever started it says how it went, or nothing is known of how it went.
  const endRun = useCallback(({ told }) => {
    const r = runNow.current
    runNow.current = null
    setRun(null)
    if (r && !told) setEnded({ id: ++endings.current, shown: r.shown, failed: r.failed, stopped: r.stopped })
  }, [])

  // Show the progress card for whatever job the server is working on, and
  // carry on to the next queued one when it ends. Used on mount (a reload
  // mid-run lost our state), and after a statement is uploaded: the server
  // starts sorting by itself, and a second statement queues behind the first.
  // While a job is already tracked that loop picks up the next one, and this only
  // counts what has joined the line.
  const again = useRef(false)
  const lost = useRef(false)
  const retry = useRef(null)
  const watchJobs = useCallback(async () => {
    const asked = attached.current
    again.current = true
    let active
    try {
      active = await getActiveAnnotationJobs()
    } catch {
      if (lost.current && !attached.current && mounted.current) retry.current = setTimeout(watchJobs, LOST_RETRY_MS)
      return
    }
    if (!mounted.current) return
    if (attached.current) {
      if (asked && runNow.current) note(active)
      return
    }
    lost.current = false
    if (!active.length) return
    attached.current = true
    while (active.length && mounted.current) {
      const [first, ...queued] = active
      setJob(first)
      note(active)
      try {
        const result = await pollAnnotationJob(first.id, j => {
          setJob(j)
          // What waits behind another kind of job is not in its answer.
          note(j.kind === 'annotate' ? [j] : [j, ...queued], { polled: true })
        })
        if (first.kind === 'annotate' && result?.llm_error && runNow.current) runNow.current.stopped = true
      } catch (e) {
        if (noAnswer(e)) { lost.current = true; break }
        if (first.kind === 'annotate' && runNow.current) runNow.current.failed = true
      }
      // The next one is known before this one's progress goes, so nothing blinks between them.
      again.current = false
      try { active = await getActiveAnnotationJobs() } catch { lost.current = true; break }
    }
    attached.current = false
    if (!mounted.current) return
    setJob(null)
    endRun({ told: lost.current })
    if (lost.current) retry.current = setTimeout(watchJobs, LOST_RETRY_MS)
    // A statement that landed while the last answer was on its way.
    else if (again.current) watchJobs()
  }, [note, endRun])

  const startAnnotation = useCallback(async body => {
    // A job this tab already tracks (started here or re-attached on mount)
    // holds the slot; don't overwrite its card with a run that can't start.
    if (attached.current) throw new JobBusyError(trackedKind.current)
    // Show the card immediately (indeterminate) instead of waiting for the
    // first poll to come back.
    attached.current = true
    setJob({ status: 'queued', kind: 'annotate' })
    try {
      return await runAnnotationJob(body, j => { setJob(j); note([j], { polled: true }) })
    } finally {
      setJob(null)
      endRun({ told: true })
      attached.current = false
      // Statements may have queued behind this run (an upload while it ran):
      // keep the card, and with it the disabled Sort again, until they finish.
      if (mounted.current) watchJobs()
    }
  }, [watchJobs, note, endRun])

  useEffect(() => {
    mounted.current = true
    watchJobs()
    return () => { mounted.current = false; clearTimeout(retry.current) }
  }, [watchJobs])

  const holdLine = useCallback(() => {
    setLines(n => n + 1)
    return () => setLines(n => n - 1)
  }, [])

  return (
    <AnnotationJobContext.Provider value={{ job, run, ended, lineShown: lines > 0, holdLine, startAnnotation, watchJobs }}>
      {children}
    </AnnotationJobContext.Provider>
  )
}

export function useAnnotationJob() {
  return useContext(AnnotationJobContext)
}
