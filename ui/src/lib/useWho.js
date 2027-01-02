import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '../contexts/ToastContext.jsx'
import { leftUnanswered, nameWho } from './who.js'

/**
 * "Who is this?" on a page: the question that is open, and what becomes of it.
 *
 *   const { who, ask, skip, answer, drop } = useWho({ onSkip, onAnswer, onFail, onLeave })
 *
 * - ask(w): open it. `w` is { found, transactionIds, ... }, the rest the page's own.
 * - skip(): left unanswered, and not asked again, unless they opened it (`w.opened`). While it saves, a request to close waits.
 * - answer({ name, relationship, known_id }): saves it. Rejected, the question is still open and says why.
 * - drop(): what it was asked about left the page. Without `onLeave` when the page knows.
 *
 * The page hears each once, with the question it is about, which may not be the one that is
 * open by then: onSkip(w); onAnswer(w, res, open) once it is saved, `open` false when the
 * question was gone already; onFail(w, error) when it was gone and was not saved; and
 * onLeave(w) when it, or the page, went before an answer.
 */
export function useWho(handlers) {
  const [who, setWho] = useState(null)
  const open = useRef(null)
  const saving = useRef(null)
  const on = useRef(handlers)
  on.current = handlers

  const toast = useToast()
  const set = useCallback(w => {
    open.current = w
    setWho(w)
  }, [])

  // On a phone the message of an earlier answer would lie over this question's answers.
  const ask = useCallback(w => {
    toast.clear?.()
    set(w)
  }, [set, toast])

  const skip = useCallback(() => {
    const w = open.current
    if (!w || saving.current === w) return
    if (!w.opened) leftUnanswered(w.found)
    set(null)
    on.current.onSkip(w)
  }, [set])

  const answer = useCallback(async said => {
    const w = open.current
    if (!w || saving.current) return
    saving.current = w
    let res
    try {
      res = await nameWho(w.transactionIds, said)
    } catch (e) {
      if (open.current === w) throw e
      on.current.onFail(w, e)
      return
    } finally {
      saving.current = null
    }
    const still = open.current === w
    if (still) set(null)
    await on.current.onAnswer(w, res, still)
  }, [set])

  const drop = useCallback(({ quiet = false } = {}) => {
    const w = open.current
    if (!w) return
    set(null)
    if (saving.current !== w && !quiet) on.current.onLeave(w)
  }, [set])

  // The page itself goes: nothing is drawn any more, and the category still has its message.
  useEffect(() => () => {
    const w = open.current
    open.current = null
    if (w && saving.current !== w) on.current.onLeave(w)
  }, [])

  return { who, ask, skip, answer, drop }
}
