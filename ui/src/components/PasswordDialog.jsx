import { useEffect, useRef, useState } from 'react'
import { useTopDialog } from '../lib/useDialog.js'
import { Button, Dialog, Field, Input } from './ui'

// How long without a key before it may come up by itself.
const QUIET_MS = 1000

// Whether the person is typing anywhere in the app. A dialog that opens then takes the rest
// of the words, and an Enter meant for something else would send them as a password.
function useTyping() {
  const [typing, setTyping] = useState(false)
  useEffect(() => {
    let timer
    const onKey = () => {
      setTyping(true)
      clearTimeout(timer)
      timer = setTimeout(() => setTyping(false), QUIET_MS)
    }
    window.addEventListener('keydown', onKey, true)
    return () => { window.removeEventListener('keydown', onKey, true); clearTimeout(timer) }
  }, [])
  return typing
}

// Asks for the password of a locked PDF, on whatever page the person is. By itself it never
// comes over another open dialog or while the person types: it waits until that has ended.
//
// The password stays in the field until it is handed to `onOpen`; it is never in React state.
// The field tells the browser that it is not a login. `autocomplete="off"` does not stop an
// offer to save a password; a one-time code is meant to, in Chrome, and is not proven for
// Safari and Firefox. The data attributes ask the same of 1Password, LastPass and Bitwarden.
//
// Props: entry (the file asked about, or null), byHand (asked for from its row: at once), others (how many more are locked), wrong (why
// the last password was refused), busy (it is being tried), onOpen(password), onLeave, onClose.
export default function PasswordDialog({ entry, byHand, others, wrong, busy, onOpen, onLeave, onClose }) {
  const input = useRef(null)
  const top = useTopDialog()
  const typing = useTyping()
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!entry) setShown(false)
    else if (!top && (byHand || !typing)) setShown(true)
  }, [entry, top, byHand, typing])
  const open = shown && entry !== null

  // Ready for the next try: after a wrong password, and when it asks about another file.
  useEffect(() => {
    if (!open || busy || !input.current) return
    input.current.value = ''
    input.current.focus()
  }, [open, busy, entry?.id])

  // What opened it may be gone from the page by the time it closes (the file's row button).
  // Focus then goes to the page's content, so the keyboard does not start from the top.
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !open && document.activeElement === document.body) document.getElementById('main')?.focus()
    wasOpen.current = open
  }, [open])

  function submit() {
    if (busy) return
    input.current.focus()
    if (input.current.value) onOpen(input.current.value)
  }

  const hint = [
    entry?.tried && !wrong && "The password you gave didn't open this one.",
    others > 0 && `We also try it on your ${others === 1 ? 'other locked file' : `${others} other locked files`}.`,
    'We never store it.',
  ].filter(Boolean).join(' ')

  return (
    <Dialog
      open={open}
      title="This PDF is locked"
      size="sm"
      dismissOnBackdrop={false}
      onClose={onClose}
      onConfirm={submit}
      footer={(
        <>
          <Button onClick={onLeave} disabled={busy}>Leave it out</Button>
          <Button variant="primary" onClick={submit} loading={busy}>Open</Button>
        </>
      )}
    >
      <Field
        label={<>Password for <span className="break-all">{entry?.file.name}</span></>}
        hint={hint}
        error={wrong && <span role="alert">{wrong}</span>}
      >
        <Input
          ref={input}
          data-autofocus
          type="password"
          autoComplete="one-time-code"
          autoCapitalize="off"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          data-bwignore
          readOnly={busy}
        />
      </Field>
    </Dialog>
  )
}
