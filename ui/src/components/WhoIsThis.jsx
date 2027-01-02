import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { asWords, findNamesake } from '../lib/who.js'
import { couldnt } from '../lib/errors.js'
import { capCharacters } from '../lib/text.js'
import { Button, Field, Input } from './ui'

const RELATIONSHIPS = ['friend', 'family', 'colleague', 'landlord', 'other']
const MAX_NAME = 80
const LOOK_UP_MS = 250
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
 * answers, one press skips. Its title is the box's or the dialog's it stands in.
 *
 * - found: what findWho (lib/who.js) gave.
 * - onAnswer({ person, name, relationship }): saves it and returns a promise. `person` is who
 *   in People it is, or null for someone new. Rejected, the question says why and stays.
 * - onSkip: also for a press beside it, with `shield`.
 * - shield: it stands in a box that is no dialog.
 */
export default function WhoIsThis({ found, onAnswer, onSkip, shield = false }) {
  const { existing } = found
  const [name, setName] = useState(existing?.name ?? found.name)
  // Who in People has the name in the field: { name, person }.
  const [looked, setLooked] = useState({ name: found.name, person: found.namesake })
  const [saving, setSaving] = useState(null)
  const [error, setError] = useState(null)
  const busy = useRef(false)
  const root = useRef(null)
  const field = useRef(null)

  // The question itself, not its first button: the Enter that picked the category must not
  // also answer.
  useEffect(() => { root.current.focus({ preventScroll: true }) }, [])

  const typed = name.trim()
  useEffect(() => {
    if (existing || !typed || same(typed, looked.name)) return undefined
    let stale = false
    const timer = setTimeout(() => {
      findNamesake(found, typed).then(person => { if (!stale) setLooked({ name: typed, person }) }, () => {})
    }, LOOK_UP_MS)
    return () => { stale = true; clearTimeout(timer) }
  }, [existing, typed, looked, found])

  const namesake = !existing && same(typed, looked.name) ? looked.person : null
  const known = existing ?? (namesake?.can_take_match ? namesake : null)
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
      let person = known
      // Pressed before the name just typed was looked up.
      if (!existing && !same(typed, looked.name)) {
        const other = await findNamesake(found, typed)
        setLooked({ name: typed, person: other })
        person = other?.can_take_match ? other : null
      }
      await onAnswer({ person, name: typed, relationship })
    } catch (e) {
      setError(couldnt('save that', e))
      busy.current = false
      setSaving(null)
    }
  }
  const skip = () => { if (!busy.current) onSkip() }

  return (
    <div ref={root} tabIndex={-1} role="group" aria-label="Who is this?" aria-busy={saving ? true : undefined} className="focus:outline-none">
      {shield && <Shield onPress={event => { if (event.detail <= 1) skip() }} />}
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
        {known && <span className="mt-1.5 block">Already in People{asWords(known.relationship)}. Your answer goes to them.</span>}
        {namesake && !known && <span className="mt-1.5 block">Someone else in People has this name, found by another match.</span>}
      </p>
      <div role="group" aria-label="What they are to you" className="mt-3 flex flex-wrap gap-2">
        {choices.map(relationship => (
          <Button
            key={relationship}
            size="sm"
            loading={saving === relationship}
            aria-disabled={saving ? true : undefined}
            // The second press of a double click may land here after the first picked the category.
            onClick={event => { if (event.detail <= 1) answer(relationship) }}
            className="capitalize"
          >
            {relationship}
          </Button>
        ))}
      </div>
      <Button
        size="sm"
        variant="ghost"
        className="-ml-3 mt-2"
        aria-disabled={saving ? true : undefined}
        onClick={event => { if (event.detail <= 1) skip() }}
      >
        Skip
      </Button>
    </div>
  )
}
