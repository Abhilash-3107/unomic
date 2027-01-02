import { useCallback, useEffect, useRef } from 'react'
import { useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useOnUndone } from './undone.js'

// How long after the last read another may start, by what asked for it. Categorising moves
// every second or so, so it is followed at a distance; its end is read at once.
export const WHILE_RUNNING_MS = 10_000
export const SHORTLY_MS = 2_000
// What was open to another question at the moment (a page being read, an edit on its way).
const BUSY_MS = 1_000
// A read that failed is tried again by itself, less and less often.
const RETRY_MS = [5_000, 15_000, 60_000]

const hidden = () => document.visibilityState === 'hidden'

/**
 * Keeps a list up to date without a button. `read` reads it again behind the screen: it
 * resolves to true when it is up to date, 'later' when something else was going on, and false
 * when it could not be read.
 *
 * It is asked when categorising moves on or ends, when a statement lands, after any undo or
 * approved change (`onChanged`, when given, is told of those first and returns true when it
 * took care of it), and when the person comes back to the window. Never while the window is
 * hidden, and never twice at the same time: what comes meanwhile is one more read after it.
 */
export function useAutoRefresh(read, { onChanged } = {}) {
  const { job = null, run = null, watchJobs } = useAnnotationJob() ?? {}
  const latest = useRef(read)
  latest.current = read
  const state = useRef(null)
  // The screen read its list as it opened.
  state.current ??= { timer: null, due: 0, last: performance.now(), reading: false, next: null, failed: 0, gone: false }

  const ask = useCallback((gap = 0) => {
    const s = state.current
    // Coming back reads it.
    if (s.gone || hidden()) return
    if (s.reading) {
      s.next = Math.min(s.next ?? Infinity, gap)
      return
    }
    const now = performance.now()
    const due = Math.max(now, s.last + gap)
    if (s.timer !== null && s.due <= due) return
    clearTimeout(s.timer)
    s.due = due
    s.timer = setTimeout(async () => {
      s.timer = null
      if (hidden()) return
      s.reading = true
      s.last = performance.now()
      let outcome = false
      try { outcome = await latest.current() } catch { /* as a read that failed */ }
      s.reading = false
      const next = s.next
      s.next = null
      if (outcome === 'later') {
        ask(BUSY_MS)
        return
      }
      if (outcome) s.failed = 0
      else ask(RETRY_MS[Math.min(s.failed++, RETRY_MS.length - 1)])
      if (next !== null) ask(next)
    }, due - now)
  }, [])

  useEffect(() => {
    const s = state.current
    s.gone = false
    return () => {
      s.gone = true
      clearTimeout(s.timer)
      s.timer = null
    }
  }, [])

  const busy = job !== null
  const done = run?.done ?? null
  const before = useRef({ busy, done })
  useEffect(() => {
    const was = before.current
    before.current = { busy, done }
    if (was.busy && !busy) ask()
    else if (busy && done !== null && done !== was.done) ask(WHILE_RUNNING_MS)
  }, [busy, done, ask])

  const landed = useAddQueue().entries.filter(e => e.statement).length
  const had = useRef(landed)
  useEffect(() => {
    if (landed > had.current) ask(SHORTLY_MS)
    had.current = landed
  }, [landed, ask])

  useOnUndone(detail => { if (!onChanged?.(detail)) ask() })

  useEffect(() => {
    let away = hidden()
    const left = () => { away = true }
    const back = () => {
      if (hidden()) { away = true; return }
      if (!away) return
      away = false
      // Categorising started in another window is followed from here on.
      watchJobs?.()
      ask(SHORTLY_MS)
    }
    window.addEventListener('blur', left)
    window.addEventListener('focus', back)
    document.addEventListener('visibilitychange', back)
    return () => {
      window.removeEventListener('blur', left)
      window.removeEventListener('focus', back)
      document.removeEventListener('visibilitychange', back)
    }
  }, [ask, watchJobs])
}
