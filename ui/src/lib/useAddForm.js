import { useEffect, useRef, useState } from 'react'

// A form that is there when asked for, behind a button that stands in its place. Focus goes to
// the first field on opening and back to the button on closing. What was typed belongs to the
// caller, so closing the form never throws it away.
export function useAddForm() {
  const [open, setOpen] = useState(false)
  const buttonRef = useRef(null)
  const firstRef = useRef(null)
  const formRef = useRef(null)
  // Set by a person's own opening or closing, so that mounting moves no focus.
  const move = useRef(false)

  useEffect(() => {
    if (!move.current) return
    move.current = false
    ;(open ? firstRef : buttonRef).current?.focus()
  }, [open])

  const set = next => { move.current = true; setOpen(next) }

  return {
    open,
    buttonRef,
    firstRef,
    formRef,
    show: () => set(true),
    close: () => set(false),
    // After saving. Someone who has moved elsewhere meanwhile is left there.
    saved: () => {
      const at = document.activeElement
      if (at === document.body || formRef.current?.contains(at)) set(false)
      else setOpen(false)
    },
    // Where focus goes when the last row of a list is removed.
    fallback: () => (open ? firstRef : buttonRef).current,
    onKeyDown: e => { if (e.key === 'Escape' && !e.defaultPrevented) set(false) },
  }
}
