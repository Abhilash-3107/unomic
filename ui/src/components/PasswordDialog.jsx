import { useEffect, useRef, useState } from 'react'
import { useTopDialog } from '../lib/useDialog.js'
import { Button, Dialog, Field, Input } from './ui'

// Asks for the password of a locked PDF, on whatever page the person is, and never over
// another open dialog: it waits until that one is closed.
//
// The password stays in the field until it is handed to `onOpen`; it is never in React state.
// The field tells the browser that it is not a login: browsers offer to save any password field,
// `autocomplete="off"` included, but not a one-time code. The data attributes say the same to
// 1Password, LastPass and Bitwarden.
//
// Props: entry (the file asked about, or null), others (how many more are locked), wrong (why
// the last password was refused), busy (it is being tried), onOpen(password), onLeave, onClose.
export default function PasswordDialog({ entry, others, wrong, busy, onOpen, onLeave, onClose }) {
  const input = useRef(null)
  const top = useTopDialog()
  const [shown, setShown] = useState(false)
  useEffect(() => {
    if (!entry) setShown(false)
    else if (!top) setShown(true)
  }, [entry, top])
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
