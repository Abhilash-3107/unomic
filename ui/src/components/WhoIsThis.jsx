import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { asWords } from '../lib/who.js'
import { couldnt } from '../lib/errors.js'
import { appeared } from '../lib/strayPress.js'
import { capCharacters } from '../lib/text.js'
import { Button, Field, Input } from './ui'

const RELATIONSHIPS = ['friend', 'family', 'colleague', 'landlord', 'other']
const MAX_NAME = 80
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()

// Over the page, under the box: a press beside the question only leaves it, as it would in a
// dialog. The list under it can move up then, and another row's button come under the pointer.
function Shield({ onPress }) {
  const el = useRef(null)
  useEffect(() => {
    const node = el.current
    const keep = event => event.stopPropagation()
    node.addEventListener('pointerdown', keep)
    return () => node.removeEventListener('pointerdown', keep)
  }, [])
  return createPortal(<div ref={el} data-who-shield className="fixed inset-0 z-sticky" onClick={onPress} />, document.body)
}

/**
 * "Who is this?", for a payee just put under transfers to people. One press on what they are
 * answers, one press skips. After Family they have said what this is, so there is one button.
 * Its title is the box's or the dialog's it stands in.
 *
 * - found: what findWho (lib/who.js) gave.
 * - family: the category they chose is Family.
 * - onAnswer({ name, relationship }): saves it and returns a promise. Rejected, the question
 *   says why and stays.
 * - onSkip: also for a press beside it, with `shield`.
 * - shield: it stands in a box that is no dialog.
 */
export default function WhoIsThis({ found, family = false, onAnswer, onSkip, shield = false }) {
  const { existing, namesake } = found
  const [name, setName] = useState(existing?.name ?? found.name)
  const [saving, setSaving] = useState(null)
  const [error, setError] = useState(null)
  const busy = useRef(false)
  const root = useRef(null)
  const field = useRef(null)

  // The question itself, not its first button: the Enter that picked the category must not
  // also answer.
  useEffect(() => { root.current.focus({ preventScroll: true }) }, [])
  // Nor the second press of a double click, here or on what is under it once it goes.
  useEffect(() => { appeared(); return appeared }, [])

  const typed = name.trim()
  const known = existing ?? (namesake && same(typed, namesake.name) ? namesake : null)
  const renames = existing && typed && !same(typed, existing.name)
  // What they are already may be none of these ("dad").
  const choices = known?.relationship && !RELATIONSHIPS.includes(known.relationship)
    ? [known.relationship, ...RELATIONSHIPS] : RELATIONSHIPS

  async function answer(relationship) {
    if (busy.current) return
    if (!typed) {
      setError('Type their name first.')
      field.current.focus()
      return
    }
    busy.current = true
    setSaving(relationship)
    setError(null)
    try {
      await onAnswer({ name: typed, relationship })
    } catch (e) {
      setError(couldnt('save that', e))
      busy.current = false
      setSaving(null)
    }
  }
  const skip = () => { if (!busy.current) onSkip() }
  const answerButton = (relationship, words) => (
    <Button
      key={relationship}
      size="sm"
      loading={saving === relationship}
      aria-disabled={saving ? true : undefined}
      onClick={() => answer(relationship)}
    >
      {words}
    </Button>
  )

  return (
    <div ref={root} tabIndex={-1} role="group" aria-label="Who is this?" aria-busy={saving ? true : undefined} className="focus:outline-none">
      {shield && <Shield onPress={skip} />}
      <Field label="Name" error={error}>
        <Input
          ref={field}
          value={name}
          autoComplete="off"
          readOnly={Boolean(saving)}
          onChange={e => { setName(capCharacters(e.target.value, MAX_NAME)); setError(null) }}
        />
      </Field>
      <p role="status" className="text-sm text-muted">
        {renames
          ? <span className="mt-1.5 block break-words">This renames {existing.name} in People.</span>
          : known && <span className="mt-1.5 block">Already in People{asWords(known.relationship)}. Your answer goes to them.</span>}
      </p>
      {family
        ? <div className="mt-3">{answerButton('family', 'Add as family')}</div>
        : (
          <div role="group" aria-label="What they are to you" className="mt-3 flex flex-wrap gap-2">
            {choices.map(relationship => answerButton(relationship, relationship[0].toUpperCase() + relationship.slice(1)))}
          </div>
        )}
      <Button
        size="sm"
        variant="ghost"
        className="-ml-3 mt-2"
        aria-disabled={saving ? true : undefined}
        onClick={skip}
      >
        Skip
      </Button>
    </div>
  )
}
