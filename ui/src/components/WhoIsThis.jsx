import { useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { asWords } from '../lib/who.js'
import { couldnt } from '../lib/errors.js'
import { appeared } from '../lib/strayPress.js'
import { capCharacters } from '../lib/text.js'
import { Button, Field, Input } from './ui'
import { cx } from './ui/cx.js'

const RELATIONSHIPS = ['friend', 'family', 'colleague', 'landlord']
const MAX_NAME = 80
const MAX_RELATIONSHIP = 40
const capital = word => word[0].toUpperCase() + word.slice(1)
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

// What is known of the name given.
function KnownNote({ person, typed }) {
  if (!person) return null
  return typed && !same(typed, person.name)
    ? <>This renames {person.name} in People.</>
    : <>Already in People{asWords(person.relationship)}. Your answer goes to them.</>
}

/**
 * "Who is this?", for a payee about to go under transfers to people. One press on what they are
 * answers, or they type it ("sister"), and nothing is saved until they do or say so. After Family they have said what
 * this is, so there is one button, and the field for who exactly.
 * Its title is the box's or the dialog's it stands in.
 *
 * - found: what findWho (lib/who.js) gave.
 * - family: the category they chose is Family.
 * - onAnswer({ name, relationship, known_id }): saves it and returns a promise; `known_id` is the
 *   person the question says it goes to. Rejected, the question says why and stays: when the
 *   name is someone's it did not say, it says so now, and the next press is for them.
 * - onAnyway: saves the category alone. Left out where nothing waits to be saved.
 * - onClose: saves nothing. Also for a press beside it, with `shield`.
 * - shield: it stands in a box that is no dialog.
 */
export default function WhoIsThis({ found, family = false, onAnswer, onAnyway, onClose, shield = false }) {
  const { existing, namesake } = found
  const [name, setName] = useState(existing?.name ?? found.name)
  const [other, setOther] = useState(null) // what they are, typed; null until then
  const [saving, setSaving] = useState(null)
  const [error, setError] = useState(null)
  const [met, setMet] = useState(null) // { person, name }: who the server said that name is
  const busy = useRef(false)
  const root = useRef(null)
  const field = useRef(null)
  const errorId = useId()

  // The question itself, not its first button: the Enter that picked the category must not
  // also answer.
  useEffect(() => { root.current.focus({ preventScroll: true }) }, [])
  // Nor the second press of a double click, here or on what is under it once it goes.
  useEffect(() => { appeared(); return appeared }, [])

  const typed = name.trim()
  const told = met && same(typed, met.name) ? met.person : null
  const shown = existing ?? (namesake && same(typed, namesake.name) ? namesake : null)
  const known = told ?? shown
  // What they are already may be none of the buttons ("dad"): then it stands in the field.
  const already = known?.relationship && !RELATIONSHIPS.includes(known.relationship) ? capital(known.relationship) : ''
  const word = other ?? already
  const typedOther = word.trim().toLowerCase()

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
      await onAnswer({ name: typed, relationship, known_id: known?.id ?? null })
    } catch (e) {
      if (e.body?.person) {
        setMet({ person: e.body.person, name: typed })
        appeared() // a quick second press is no answer to what has just been said
      } else setError(couldnt('save that', e))
      busy.current = false
      setSaving(null)
    }
  }
  const unlessBusy = act => () => { if (!busy.current) act() }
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
      {shield && <Shield onPress={unlessBusy(onClose)} />}
      <Field label="Name">
        <Input
          ref={field}
          value={name}
          autoComplete="off"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          readOnly={Boolean(saving)}
          onChange={e => { setName(capCharacters(e.target.value, MAX_NAME)); setError(null) }}
        />
      </Field>
      {/* Overtaken by what a press brought, it keeps its room, so the choices stay. */}
      <p role="status" className={cx('break-words text-sm text-muted', shown && 'mt-1.5', told && 'invisible')}>
        <KnownNote person={shown} typed={typed} />
      </p>
      {family
        ? <div className="mt-3">{answerButton('family', 'Add as family')}</div>
        : (
          <div role="group" aria-label="What they are to you" className="mt-3 flex flex-wrap gap-2">
            {RELATIONSHIPS.map(relationship => answerButton(relationship, capital(relationship)))}
          </div>
        )}
      <form
        className="mt-4 flex items-end gap-2"
        onSubmit={event => { event.preventDefault(); if (typedOther) answer(typedOther) }}
      >
        <Field label={family ? 'Who exactly?' : 'Or type it'} className="min-w-0 flex-1">
          <Input
            value={word}
            placeholder={family ? 'Sister, mom, cousin' : 'Sister, mom, flatmate'}
            autoComplete="off"
            autoCapitalize="none"
            readOnly={Boolean(saving)}
            onChange={e => { setOther(capCharacters(e.target.value, MAX_RELATIONSHIP)); setError(null) }}
          />
        </Field>
        <Button type="submit" loading={Boolean(saving) && saving === typedOther} aria-disabled={saving || !typedOther ? true : undefined}>Save</Button>
      </form>
      {/* What a press brought stands here, in two lines of room kept for it: a sheet grows
          upwards, and would take the button just pressed from under the finger. */}
      <div className="mt-2 min-h-20 pointer-coarse:min-h-[5.75rem]">
        <p id={errorId} role="status" className={cx('break-words text-sm', error ? 'text-negative' : 'text-muted')}>
          {error ?? <KnownNote person={told} typed={typed} />}
        </p>
        <div className={cx('-ml-3 flex gap-1', (error || told) && 'mt-1')}>
          {onAnyway && <Button size="sm" variant="ghost" aria-disabled={saving ? true : undefined} onClick={unlessBusy(onAnyway)}>Save anyway</Button>}
          <Button size="sm" variant="ghost" aria-disabled={saving ? true : undefined} onClick={unlessBusy(onClose)}>Cancel</Button>
        </div>
      </div>
    </div>
  )
}
