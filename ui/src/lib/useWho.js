import { useCallback, useEffect, useRef, useState } from 'react'
import { useToast } from '../contexts/ToastContext.jsx'
import { findWho, leftUnanswered, nameWho } from './who.js'

/**
 * "Who is this?" on a page. It comes before anything is saved: a category that waits for it is
 * written with its answer, by "Save anyway", or not at all.
 *
 *   const { who, askFirst, ask, answer, anyway, close } = useWho({ onAnswer, onFail })
 *   if (await askFirst(id, label, { transactionIds, seen, save })) return // nothing is written
 *
 * - askFirst(id, label, w, wanted): whether the save stops here, for the question has come up, or
 *   `wanted()` says they turned away while it was looked up. `w` is the page's own, with:
 *   `transactionIds` and `seen`, what the answer is for; and `save()`, the save without a
 *   person, which resolves to true once it is done and says itself why it is not.
 * - ask(w): open it about transactions that have their category. `w` has `found`, and no `save`.
 * - answer({ name, relationship, known_id }): saves who it is, and the category with them, as one
 *   change. Rejected, nothing was saved, and the question is still open and says why.
 * - anyway(): the category alone. The payee is not asked about again.
 * - close(): nothing is saved. While an answer is being saved it stays, and this is false;
 *   `gone`, what it is about left the page, and it goes whatever is under way.
 *
 * onAnswer(w, res, open) once it is saved, `open` false when the question was gone already;
 * onFail(w, error) when it was gone and was not saved.
 */
export function useWho(handlers) {
  const [who, setWho] = useState(null)
  const open = useRef(null)
  const saving = useRef(null)
  const here = useRef(true)
  const on = useRef(handlers)
  on.current = handlers

  const toast = useToast()
  const set = useCallback(w => {
    open.current = w
    setWho(w)
  }, [])
  useEffect(() => {
    here.current = true
    return () => {
      here.current = false
      open.current = null
    }
  }, [])

  // On a phone the message of an earlier answer would lie over this question's answers.
  const ask = useCallback(w => {
    toast.clear?.()
    set(w)
  }, [set, toast])

  const askFirst = useCallback(async (id, label, w, wanted = () => true) => {
    const found = await findWho(id, label)
    if (!found) return false
    if (here.current && wanted()) ask({ ...w, found, label })
    return true
  }, [ask])

  const close = useCallback(({ gone = false } = {}) => {
    if (!open.current || (!gone && saving.current === open.current)) return false
    set(null)
    return true
  }, [set])

  const anyway = useCallback(async () => {
    const w = open.current
    if (!w || saving.current) return
    set(null)
    if (await w.save()) leftUnanswered(w.found)
  }, [set])

  const answer = useCallback(async said => {
    const w = open.current
    if (!w || saving.current) return
    saving.current = w
    let res
    try {
      res = await nameWho(w.transactionIds, said, w.save && { label: w.label, seen: w.seen })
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

  return { who, askFirst, ask, answer, anyway, close }
}
