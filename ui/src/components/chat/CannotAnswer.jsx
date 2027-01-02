import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { Button, Card } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useToast } from '../../contexts/ToastContext.jsx'
import { api } from '../../lib/api.js'
import { couldnt } from '../../lib/errors.js'
import { MODEL_SETTINGS, useAddModelPath } from '../../lib/useAddModelPath.js'
import CheckProgress from './CheckProgress.jsx'

// In place of the message box while no question can be taken: with no model connected, while
// the built-in one downloads (the progress card shows how far it is), and while that one, which
// does one thing at a time, is being checked. `takesFocus`: the
// box would have had the keyboard, which a phone leaves to a tap.
export default function CannotAnswer({ takesFocus }) {
  const { status, refreshStatus, closePanel } = useChat()
  const { pathname } = useLocation()
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const where = useAddModelPath()
  const { state } = status
  const action = useRef(null)
  // The box has gone and taken the keyboard with it.
  useEffect(() => {
    if (takesFocus && document.activeElement === document.body) action.current?.focus({ preventScroll: true })
  }, [takesFocus, state])
  // And back to the box, where this had it.
  useLayoutEffect(() => () => {
    if (document.activeElement?.closest('[data-cannot-answer]')) {
      queueMicrotask(() => document.querySelector('[data-composer]')?.focus({ preventScroll: true }))
    }
  }, [])

  // Beside that page already: it is uncovered.
  function add(event) {
    if (where !== MODEL_SETTINGS || pathname !== where) return
    event.preventDefault()
    closePanel()
  }

  async function stop() {
    if (busy) return
    setBusy(true)
    try {
      await api.delete('/chat/check')
    } catch (e) {
      toast(couldnt('stop the check', e), 'error')
    } finally {
      refreshStatus()
      setBusy(false)
    }
  }

  return (
    <Card as="section" aria-label="Solon can't answer yet" data-cannot-answer className="space-y-3 text-left">
      {/* With nothing to press, the words hold the keyboard. */}
      <p ref={state === 'downloading' ? action : undefined} tabIndex={-1} aria-live="polite" className="text-ink focus:outline-none">{status.reason}</p>
      {state === 'checking' && <CheckProgress stopRef={action} progress={status.progress} className="" onStop={stop} />}
      {state === 'no_model' && <Button ref={action} as={Link} to={where} onClick={add} variant="primary">Add a model</Button>}
    </Card>
  )
}
