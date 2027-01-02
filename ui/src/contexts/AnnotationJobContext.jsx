import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { JobBusyError, getActiveAnnotationJobs, runAnnotationJob } from '../lib/api.js'
import { leftByRun } from '../lib/annotationSummary.js'
import { observe } from '../lib/categorising.js'
import { followJob, noAnswer, waitForAnswer } from '../lib/followJob.js'
import { useOnUndone } from '../lib/undone.js'

const AnnotationJobContext = createContext(null)

// A run is shown once it is still at work this long after this tab first saw it, so that
// nothing flashes for a short one.
const SHOW_AFTER_MS = 3000
// The card in the corner waits this long after a page with the large line is left: the next
// page may have the line too, once it has loaded.
const LINE_LINGERS_MS = 1000

const isOver = job => job.status === 'completed' || job.status === 'failed'

// App-wide tracker for the running auto-annotate job (and the queue behind it).
// Pages start a job through startAnnotation and handle their own success/error
// side effects;
// the polled progress lives here so the floating card in Layout survives
// navigating between pages while the job runs.
//
// `job` is the one job at work, of any kind. `run` is the categorising as the person sees it:
// every statement at work or in line counted as one, with the time left (lib/useCategorising.js
// reads it). `ended` says how the last run went, for the one message about it: `earlier` is the
// result of a statement whose model was left by a switch. `away` is a job whose app stopped
// answering.
export function AnnotationJobProvider({ children }) {
  const [job, setJob] = useState(null)
  const [run, setRun] = useState(null)
  const [ended, setEnded] = useState(null)
  const [gone, setGone] = useState(false)
  // How many large lines are on the screen: the card in the corner makes way for them.
  const [lines, setLines] = useState(0)
  // Guards the mount re-attach from racing a locally started job.
  const attached = useRef(false)
  // The tracked job's kind, for a busy message that names what's running.
  const trackedKind = useRef(null)
  const track = useCallback(next => { trackedKind.current = next?.kind ?? null; setJob(next); setGone(false) }, [])
  const mounted = useRef(true)

  // The run being put together: what each of its jobs has done, by id, and the pace.
  const runNow = useRef(null)
  const endings = useRef(0)

  // Jobs as the server just gave them, the one at work first. `whole` is every job there is:
  // one that waited and is no longer on it went with its statement, and is not counted.
  const note = useCallback((list, { whole = false } = {}) => {
    const ours = list.filter(j => j.kind === 'annotate' && j.id)
    if (!ours.length && !runNow.current) return
    const now = performance.now()
    const r = runNow.current ??= { jobs: new Map(), since: now, pace: null, shown: false, behind: null, failed: false, stopped: false, earlier: null, matchingFailed: false }
    for (const { id, status, processed = 0, total = 0 } of ours) {
      // A job that failed is done with what it reached; the rest will not come.
      r.jobs.set(id, { done: processed, total: status === 'failed' ? processed : total, waits: status === 'queued' })
    }
    if (whole) for (const [id, { waits }] of r.jobs) if (waits && !ours.some(j => j.id === id)) r.jobs.delete(id)
    if (!r.jobs.size) {
      runNow.current = null
      setRun(null)
      return
    }
    const at = list[0]
    r.behind = at && at.kind !== 'annotate' ? at.kind : null
    if (at && !isOver(at) && now - r.since >= SHOW_AFTER_MS) r.shown = true
    const sum = pick => [...r.jobs.values()].reduce((t, j) => t + j[pick], 0)
    const [done, total] = [sum('done'), sum('total')]
    r.pace = r.behind ? null : observe(r.pace, { done, total, now })
    setRun({ done, total, left: r.pace?.left ?? null, slow: r.pace?.slow ?? false, behind: r.behind, shown: r.shown })
  }, [])

  // The app stopped answering. What was done is kept for when it is back, and not shown; the
  // pace is measured again.
  const away = useCallback(() => {
    if (runNow.current) runNow.current.pace = null
    setJob(null)
    setRun(null)
    setGone(true)
  }, [])

  // `told`: whoever started it says how it went.
  const endRun = useCallback(({ told }) => {
    const r = runNow.current
    runNow.current = null
    setRun(null)
    if (r && !told) setEnded({ id: ++endings.current, shown: r.shown, failed: r.failed, stopped: r.stopped, earlier: r.earlier, matchingFailed: r.matchingFailed })
  }, [])

  // Show the progress card for whatever job the server is working on, and
  // carry on to the next queued one when it ends. Used on mount (a reload
  // mid-run lost our state), and after a statement is uploaded: the server
  // starts sorting by itself, and a second statement queues behind the first.
  // While a job is already tracked that loop picks up the next one, and this only
  // counts what has joined the line.
  const again = useRef(false)
  const watchJobs = useCallback(async () => {
    again.current = true
    let active
    try { active = await getActiveAnnotationJobs() } catch { return }
    if (!mounted.current) return
    if (attached.current) {
      // Not while a run is being started here: the jobs on the list may be the ones before it.
      if (trackedKind.current) note(active, { whole: true })
      return
    }
    if (!active.length) return
    attached.current = true
    note(active)
    while (active.length && mounted.current) {
      const [first] = active
      track(first)
      try {
        const result = await followJob(first.id, j => { track(j); note([j]) }, away)
        const r = first.kind === 'annotate' ? runNow.current : null
        // What a switch of model left is not the doing of the model in use.
        if (r && result?.model_changed) {
          if (leftByRun(result)) r.earlier ??= result
        } else if (r && result?.llm_error) r.stopped = true
        if (r) r.matchingFailed = !!result?.matching_failed
      } catch (e) {
        // One that is no longer there did not fail: it went with its statement.
        if (e.status === 404) runNow.current?.jobs.delete(first.id)
        else if (first.kind === 'annotate' && runNow.current) runNow.current.failed = true
      }
      // The next one is known before this one's progress goes, so nothing blinks between them.
      active = null
      while (!active && mounted.current) {
        again.current = false
        try { active = await getActiveAnnotationJobs() } catch (e) {
          if (noAnswer(e)) away()
          await waitForAnswer()
        }
      }
      if (active) note(active, { whole: true })
    }
    attached.current = false
    if (!mounted.current) return
    track(null)
    endRun({ told: false })
    // A statement that landed while the last answer was on its way.
    if (again.current) watchJobs()
  }, [note, track, away, endRun])

  const startAnnotation = useCallback(async body => {
    // A job this tab already tracks (started here or re-attached on mount)
    // holds the slot; don't overwrite its card with a run that can't start.
    if (attached.current) throw new JobBusyError(trackedKind.current ?? 'annotate')
    attached.current = true
    setJob({ status: 'queued', kind: 'annotate' })
    let id = null
    const progress = j => { id = j.id; track(j); note([j]) }
    try {
      return await runAnnotationJob(body, progress)
    } catch (e) {
      // Started, and then the app stopped answering: it goes on when the app is back.
      if (!id || !noAnswer(e)) throw e
      away()
      await waitForAnswer()
      return await followJob(id, progress, away)
    } finally {
      track(null)
      endRun({ told: true })
      attached.current = false
      // Statements may have queued behind this run (an upload while it ran):
      // keep the card, and with it the disabled Sort again, until they finish.
      if (mounted.current) watchJobs()
    }
  }, [watchJobs, note, track, away, endRun])

  useEffect(() => {
    mounted.current = true
    watchJobs()
    return () => { mounted.current = false }
  }, [watchJobs])
  // A statement may have left the line, or come back to it.
  useOnUndone(() => { watchJobs() })

  const holdLine = useCallback(() => {
    setLines(n => n + 1)
    return () => { setTimeout(() => setLines(n => n - 1), LINE_LINGERS_MS) }
  }, [])

  return (
    <AnnotationJobContext.Provider value={{ job, run, ended, away: gone, lineShown: lines > 0, holdLine, startAnnotation, watchJobs }}>
      {children}
    </AnnotationJobContext.Provider>
  )
}

export function useAnnotationJob() {
  return useContext(AnnotationJobContext)
}
