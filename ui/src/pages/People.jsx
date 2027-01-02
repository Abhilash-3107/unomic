import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, NavLink, useNavigate } from 'react-router-dom'
import { flushSync } from 'react-dom'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { count } from '../lib/plural.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { txnFilterPath } from '../lib/txnLink.js'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import Balance, { Money, isSettled } from '../components/Balance.jsx'
import Amount from '../components/Amount.jsx'
import Groups from './Groups.jsx'
import {
  Button, Card, Dialog, EmptyState, Field, InlineError, Input, Page, PageHeader, SearchInput, Select, Skeleton,
} from '../components/ui'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { SEARCH_FROM } from '../lib/listSearch.js'
import { personToken } from '../lib/who.js'
import { shortName } from '../lib/text.js'

// Curated relationship choices. Family ones (dad/mom/…) make this person's
// transfers land in Transfers › Family instead of the generic Peer Transfer;
// "self" (the user's own other accounts) makes them Self Transfers. The
// mapping lives server-side (people.relationship_category).
const RELATIONSHIPS = [
  'self', 'dad', 'mom', 'sister', 'brother', 'wife', 'husband',
  'son', 'daughter', 'family', 'friend', 'roommate', 'landlord', 'colleague', 'other',
]
const RELATIONSHIP_LABELS = { self: 'You (your other account)' }

// People and its Groups view are one page: links with routes, so the view is in the address.
function ViewSwitch() {
  const link = ({ isActive }) => `inline-flex items-center rounded-control px-3 py-1.5 text-sm pointer-coarse:min-h-11 ${isActive ? 'bg-active font-medium text-ink' : 'text-muted hover:bg-hover'}`
  return (
    <nav aria-label="People views" className="mb-4 flex gap-1">
      <NavLink to="/people" end className={link}>People</NavLink>
      <NavLink to="/people/groups" className={link}>Groups</NavLink>
    </nav>
  )
}

// The page chrome is rendered once, so switching views keeps focus on the link that was
// pressed; only the body below it changes. A view reports the subtitle it knows (a count).
export default function People({ view = 'people' }) {
  const [subtitle, setSubtitle] = useState(null)
  // The view whose form is open, so one view's form never opens on the other.
  const [adding, setAdding] = useState(null)
  useEffect(() => setAdding(null), [view])
  const addButton = useRef(null)
  const groups = view === 'groups'
  const form = { addOpen: adding === view, onCloseAdd: () => setAdding(null), addButton }
  return (
    <Page>
      <PageHeader
        title="People"
        documentTitle={groups ? 'Groups' : 'People'}
        subtitle={subtitle}
        actions={(
          <Button ref={addButton} variant="primary" icon={Plus} onClick={() => setAdding(view)}>
            {groups ? 'New group' : 'Add person'}
          </Button>
        )}
      />
      <ViewSwitch />
      {groups
        ? <Groups onSubtitle={setSubtitle} {...form} />
        : <PeopleList onSubtitle={setSubtitle} {...form} />}
    </Page>
  )
}

// A line of text about a person. Saved on leaving the field or on Enter; Escape puts the saved
// text back. Inside a dialog the dialog takes Escape first, so it asks through `reverts`, by
// label, which answer whether there was something to put back.
function SavedField({ label, hint, name, value, onSave, reverts, ...input }) {
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])
  const cancelled = useRef(false)
  const field = useRef(null)
  function commit() {
    if (cancelled.current) { cancelled.current = false; return }
    const text = draft.trim()
    if (text === value) setDraft(value)
    else onSave(text)
  }
  function revert(at) {
    if (at !== field.current || draft === value) return false
    cancelled.current = true
    setDraft(value)
    at.blur()
    return true
  }
  reverts.current[label] = revert
  return (
    <Field label={label} hint={hint}>
      <Input
        {...input}
        ref={field}
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur() }
          if (e.key === 'Escape' && revert(e.currentTarget)) {
            e.preventDefault()
            e.stopPropagation()
          }
        }}
        aria-label={`${label} for ${name}`}
      />
    </Field>
  )
}

// What the app calls them, and nothing more: how they are found in a statement stays.
function RenamePerson({ person, onSave, onClose, reverts }) {
  const [draft, setDraft] = useState(person.name)
  const [saving, setSaving] = useState(false)
  const field = useRef(null)
  useEffect(() => { field.current.focus(); field.current.select() }, [])
  // The dialog takes Escape first and asks here (see SavedField).
  useEffect(() => {
    const asked = reverts.current
    asked.rename = at => {
      if (at !== field.current) return false
      onClose()
      return true
    }
    return () => { delete asked.rename }
  })
  async function save(event) {
    event.preventDefault()
    const name = draft.trim()
    if (saving || !name) return
    setSaving(true)
    // Refused, the words stay to be changed.
    if (name === person.name || await onSave(person, name)) onClose()
    else setSaving(false)
  }
  return (
    <form
      aria-label={`Rename ${person.name}`}
      onSubmit={save}
      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() } }}
    >
      <Field label="Name" hint="What the app calls them. How we find them in your statements stays the same.">
        <Input ref={field} value={draft} maxLength={80} autoComplete="off" onChange={e => setDraft(e.target.value)} />
      </Field>
      <div className="mt-2 flex gap-2">
        <Button type="submit" variant="primary" size="sm" loading={saving} disabled={!draft.trim()}>Save</Button>
        <Button variant="ghost" size="sm" onClick={onClose}>Cancel</Button>
      </div>
    </form>
  )
}

// One person: the balance and the groups it is made of, the all-time totals, and below them,
// closed until asked for, what they are to you and how they are matched.
function PersonDetail({ person, onPayments, onRemovePayee, onRename, onMatch, onRelationship, onDelete, onLeave, reverts }) {
  const [settings, setSettings] = useState(false)
  const settingsButton = useRef(null)
  const [renaming, setRenaming] = useState(false)
  const renameButton = useRef(null)
  function endRename() {
    flushSync(() => setRenaming(false))
    renameButton.current?.focus()
  }
  const [removing, setRemoving] = useState(null)
  async function removePayee(payee) {
    setRemoving(payee)
    // Its button goes with it, and the keyboard would be nowhere.
    if (await onRemovePayee(person, payee)) settingsButton.current?.focus()
    setRemoving(null)
  }
  const stats = person.stats ?? {}
  const parts = person.balance_by_group ?? []
  const matched = stats.matched ?? 0
  return (
    <div className="space-y-4">
      {renaming && <RenamePerson person={person} onSave={onRename} onClose={endRename} reverts={reverts} />}
      <div className="flex items-start justify-between gap-3">
        <p className="min-w-0 text-lg"><Balance name={person.name} balance={person.balance} /></p>
        {!person.tag_only && !renaming && (
          <Button ref={renameButton} size="sm" variant="ghost" icon={Pencil} className="-mr-3" aria-label={`Rename ${person.name}`} onClick={() => setRenaming(true)}>Rename</Button>
        )}
      </div>
      {parts.length > 0 && (
        <section aria-label="What the balance is made of">
          <h3 className="text-sm font-medium text-ink">Made up of</h3>
          <ul>
            {parts.map(g => (
              <li key={g.group_id} className="flex items-center justify-between gap-3 border-b border-rule py-3 text-base">
                <Link to={`/people/groups?group=${encodeURIComponent(g.group_id)}`} onClick={onLeave} className="rounded-control text-ink underline underline-offset-4">
                  {g.group_name}
                </Link>
                <Balance name={person.name} balance={g.net} short className="text-sm" />
              </li>
            ))}
          </ul>
        </section>
      )}
      {person.tag_only ? (
        <p className="text-sm text-muted">This name is only a tag on group transactions. Add them as a person to match their transactions in your statements.</p>
      ) : (
        <>
          <p className="text-sm text-muted">
            Sent <Amount value={stats.sent ?? 0} decimals={0} /> and received <Amount value={stats.received ?? 0} decimals={0} /> across{' '}
            {count(matched, 'transaction')} in your statements, all time.
          </p>
          {matched > 0 && (
            <Button onClick={() => onPayments(person)}>View {count(matched, 'transaction')}</Button>
          )}
          <div className="border-t border-rule pt-3">
            <Button ref={settingsButton} variant="ghost" className="-ml-3" aria-expanded={settings} onClick={() => setSettings(o => !o)}>
              Matching and relationship
            </Button>
            {settings && (
              <div className="mt-2 space-y-3">
                {person.payees?.length > 0 && (
                  <div>
                    <h3 className="text-sm font-medium text-ink">Known by</h3>
                    <ul>
                      {person.payees.map(payee => (
                        <li key={payee} className="flex items-center justify-between gap-3">
                          <span className="min-w-0 text-sm text-muted [overflow-wrap:anywhere]">{payee}</span>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="-mr-3"
                            aria-label={`Remove ${payee} from ${person.name}`}
                            loading={removing === payee}
                            disabled={removing !== null && removing !== payee}
                            onClick={() => removePayee(payee)}
                          >
                            Remove
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
                <SavedField
                  label="Statement match"
                  hint="The text that finds them in your statements"
                  name={person.name}
                  value={person.upi ?? ''}
                  onSave={val => onMatch(person, val || null)}
                  reverts={reverts}
                  placeholder="Name or payment ID as it appears"
                />
                <Field label="Relationship">
                  <Select
                    value={person.relationship ?? ''}
                    onChange={e => onRelationship(person, e.target.value)}
                    aria-label={`Relationship for ${person.name}`}
                    className="capitalize"
                  >
                    <option value="">- none</option>
                    {/* The API takes any text, so a value outside the curated list still shows. */}
                    {[...(person.relationship && !RELATIONSHIPS.includes(person.relationship) ? [person.relationship] : []), ...RELATIONSHIPS].map(r => (
                      <option key={r} value={r} className="capitalize">{RELATIONSHIP_LABELS[r] ?? r}</option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}
          </div>
          <Button variant="ghost" className="-ml-3" icon={Trash2} aria-label={`Delete ${person.name}`} onClick={() => onDelete(person)}>Delete person</Button>
        </>
      )}
    </div>
  )
}

// "Owes you ₹440" beside a name in the list; the name is not repeated.
function ListBalance({ person }) {
  return <Balance name={person.name} balance={person.balance} short className="block shrink-0 text-base first-letter:uppercase" />
}

function Total({ label, value }) {
  return (
    <div>
      <h2 className="text-sm text-muted">{label}</h2>
      <p className="num text-2xl font-medium text-ink"><Money value={value} /></p>
    </div>
  )
}

function PeopleList({ onSubtitle, addOpen, onCloseAdd, addButton }) {
  const toast = useToast()
  const say = useChangeMessage()
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [newUpi, setNewUpi] = useState('')
  const [newRel, setNewRel] = useState('')
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState('')
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [chosenId, setChosenId] = useState(null)
  // Beside the list where there is room; over it, as a dialog, where there is not.
  const wide = useMediaQuery('(min-width: 1024px)')

  // Every person is asked for once, so the totals do not follow the search box.
  const { data, error, reload, setData } = useLoad(useCallback(() => api.get('/people'), []))
  const people = data ?? []
  const searchable = people.length >= SEARCH_FROM
  const wanted = searchable ? search.trim().toLowerCase() : ''
  // A search goes with its box, so a list that grows again is not found still filtered.
  useEffect(() => { if (!searchable) setSearch('') }, [searchable])
  const shown = wanted
    ? people.filter(p => [p.name, p.upi, ...(p.payees ?? [])].some(v => v?.toLowerCase().includes(wanted)))
    : people
  const person = shown.find(p => p.id === chosenId) ?? (wide ? shown[0] : null) ?? null
  const owed = people.filter(p => !isSettled(p.balance) && p.balance > 0).reduce((sum, p) => sum + p.balance, 0)
  const owing = people.filter(p => !isSettled(p.balance) && p.balance < 0).reduce((sum, p) => sum - p.balance, 0)
  const somethingOwed = owed > 0 || owing > 0
  const total = data?.length
  useEffect(() => {
    // An empty list says so itself.
    onSubtitle?.(total ? count(total, 'person', 'people') : null)
  }, [total, onSubtitle])
  const setPeople = update => setData(prev => update(prev ?? []))

  async function create(e) {
    e.preventDefault()
    if (!newName.trim()) return
    setCreating(true)
    setCreateError('')
    try {
      const made = await api.post('/people', { name: newName.trim(), upi: newUpi.trim() || null, relationship: newRel || null })
      setNewName('')
      setNewUpi('')
      setNewRel('')
      setSearch('')
      onCloseAdd()
      reload()
      say(`Added ${shortName(made?.name ?? newName.trim())}`, made?.change_id)
    } catch (e) {
      // Shown in the dialog beside the fields that caused it, e.g. a duplicate.
      setCreateError(e.status && e.status < 500 ? e.message : couldnt('add them', e))
    } finally {
      setCreating(false)
    }
  }

  // Where focus goes once a deleted person has left the list, and the fields Escape may revert.
  const focusAfterDelete = useRef(null)
  const searchRef = useRef(null)
  const reverts = useRef({})

  useEffect(() => {
    const target = focusAfterDelete.current
    if (!target || people.some(p => p.id === target.gone)) return
    focusAfterDelete.current = null
    const next = [...document.querySelectorAll('[data-person]')].find(el => el.dataset.person === target.next)
    ;(next ?? searchRef.current ?? addButton.current)?.focus()
  })

  // Escape in a field of the person's dialog leaves the field, putting back what was typed
  // over; the next one closes the dialog.
  function dismissPerson() {
    const at = document.activeElement
    if (at instanceof HTMLElement && at.matches('input, select') && at.closest('dialog')) {
      if (!Object.values(reverts.current).some(revert => revert(at))) at.blur()
      return
    }
    setChosenId(null)
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    try {
      const removed = await api.delete(`/people/${deleteTarget.id}`)
      const at = shown.findIndex(p => p.id === deleteTarget.id)
      const next = (shown[at + 1] ?? shown[at - 1])?.id
      focusAfterDelete.current = { gone: deleteTarget.id, next }
      // Their name stays on the group payments they were tagged on, so the list is asked again.
      reload()
      say(`Deleted "${shortName(deleteTarget.name)}"`, removed?.change_id, { type: 'info' })
      setDeleteTarget(null)
      // Beside the list the neighbour is shown; over it, the dialog just closes.
      setChosenId(wide ? next ?? null : null)
    } catch (e) {
      toast(couldnt('delete', e), 'error')
    }
  }

  // True once it is off them. Their totals change with it, so they are read again.
  async function removePayee(p, payee) {
    try {
      const updated = await api.patch(`/people/${p.id}`, { remove_payee: payee })
      say(`Removed ${shortName(payee)} from ${shortName(p.name)}`, updated.change_id)
      reload()
      return true
    } catch (e) {
      toast(couldnt('remove', e), 'error')
      return false
    }
  }

  // True once it is saved. The list is in the order of its names, so it is read again, with this person still chosen.
  async function commitName(p, name) {
    try {
      const updated = await api.patch(`/people/${p.id}`, { name })
      setChosenId(p.id)
      setPeople(ps => ps.map(x => x.id === p.id ? { ...x, name: updated.name } : x))
      reload()
      say(`Renamed to ${shortName(updated.name)}`, updated.change_id)
      return true
    } catch (e) {
      toast(e.status && e.status < 500 ? e.message : couldnt('save', e), 'error')
      return false
    }
  }

  async function commitMatch(p, upi) {
    try {
      const updated = await api.patch(`/people/${p.id}`, { upi })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
      say(`Saved ${shortName(p.name)}`, updated.change_id)
    } catch (e) {
      toast(couldnt('save', e), 'error')
    }
  }

  async function commitRelationship(p, relationship) {
    const val = relationship || null
    if (val === (p.relationship ?? null)) return
    try {
      const updated = await api.patch(`/people/${p.id}`, { relationship: val })
      setPeople(ps => ps.map(x => x.id === p.id ? { ...updated, stats: x.stats, balance: x.balance, balance_by_group: x.balance_by_group } : x))
      say(`Saved ${shortName(p.name)}`, updated.change_id, { onlyIfChanged: true })
    } catch (e) {
      toast(couldnt('save', e), 'error')
    }
  }

  // Click-through: filter the transaction list to this person's matched rows.
  // Carries the display name in navigation state so the chip reads as a name.
  function viewTransactions(p) {
    if (!personToken(p)) {
      toast('Add a statement match first so we can find their transactions', 'info')
      return
    }
    navigate(txnFilterPath({ person: personToken(p) }), { state: { personName: p.name } })
  }

  const detail = person && (
    <PersonDetail
      key={person.id}
      reverts={reverts}
      person={person}
      onPayments={p => { setChosenId(null); viewTransactions(p) }}
      onRemovePayee={removePayee}
      onRename={commitName}
      onMatch={commitMatch}
      onRelationship={commitRelationship}
      onDelete={setDeleteTarget}
      onLeave={() => setChosenId(null)}
    />
  )

  let body
  if (error) body = <InlineError what="your people" error={error} onRetry={reload} />
  else if (data == null) body = <Skeleton label="Loading your people…" lines={4} />
  else if (people.length === 0) {
    body = <EmptyState title="No people yet" description="Add people to track who is involved in group transactions." />
  } else {
    body = (
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,min(24rem,50%))]">
        <Card>
          {somethingOwed && (
            <>
              <div className="mb-4 flex flex-wrap gap-x-10 gap-y-3">
                {owed > 0 && <Total label="You are owed" value={owed} />}
                {owing > 0 && <Total label="You owe" value={owing} />}
              </div>
              <p className="mb-3 text-sm text-muted">Balances count the transactions you put in groups, all time.</p>
            </>
          )}
          {searchable && (
            <SearchInput
              ref={searchRef}
              value={search}
              onChange={e => setSearch(e.target.value)}
              onClear={() => setSearch('')}
              aria-label="Search people"
              placeholder="Search people…"
              className="mb-2"
            />
          )}
          {shown.length === 0 && <p className="py-4 text-base text-muted">No one matches.</p>}
          <ul aria-label="People">
            {shown.map(p => (
              <li key={p.id} className="border-b border-rule">
                <button
                  type="button"
                  data-person={p.id}
                  aria-label={`Open ${p.name}`}
                  aria-describedby={`balance-${p.id}`}
                  aria-pressed={wide ? p.id === person?.id : undefined}
                  onClick={() => setChosenId(p.id)}
                  className="group flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-1 rounded-control py-3 text-left"
                >
                  <span className="min-w-0">
                    <span className="block text-base break-words text-ink group-hover:underline group-aria-pressed:text-accent">{p.name}</span>
                    {p.balance_by_group?.length > 0 && (
                      <span className="block text-sm text-muted">{p.balance_by_group.map(g => g.group_name).join(', ')}</span>
                    )}
                  </span>
                  <span id={`balance-${p.id}`}><ListBalance person={p} /></span>
                </button>
              </li>
            ))}
          </ul>
          <details className="mt-4 text-sm text-muted">
            <summary className="cursor-pointer rounded-control text-ink">How balances work</summary>
            <div className="mt-2 max-w-prose space-y-2">
              <p>Balance is what they owe you minus what you owe them, from the transactions you put in groups. It is the same figure on every group card, where each group shows its part. Settled means nothing is owed either way.</p>
              <p>Sent and received are all the money that moved between you and this person across every transaction in your statements that matches them, group or not. They are context, not a balance.</p>
              <p>Statement match is the text that finds this person in your bank statements, such as their name or a payment ID as it appears there.</p>
              <p>Family relationships (dad, mom, sister…) file a person's transfers under Transfers › Family. You (your other account) files them as Self Transfers. Others are Peer Transfers.</p>
            </div>
          </details>
        </Card>
        {wide && person && (
          <Card as="section" aria-labelledby="person-title" className="lg:sticky lg:top-4">
            <h2 id="person-title" className="mb-1 text-base font-medium break-words text-ink">{person.name}</h2>
            {detail}
          </Card>
        )}
      </div>
    )
  }

  // Closed, the add dialog keeps what was typed and forgets the refusal.
  // Not while it saves: the answer would then close, and empty, whatever form had been opened since.
  function closeAdd() {
    if (creating) return
    setCreateError('')
    onCloseAdd()
  }

  return (
    <>
      {body}

      <Dialog open={!wide && !!person} title={person?.name ?? ''} onClose={dismissPerson} size="lg">
        {detail}
      </Dialog>

      <Dialog
        open={addOpen}
        title="Add a person"
        onClose={closeAdd}
        footer={(
          <>
            <Button onClick={closeAdd} disabled={creating}>Cancel</Button>
            <Button type="submit" form="add-person" variant="primary" icon={Plus} loading={creating} disabled={!newName.trim()}>
              {creating ? 'Adding…' : 'Add person'}
            </Button>
          </>
        )}
      >
        <form id="add-person" onSubmit={create} className="space-y-3">
          <Field label="Name">
            <Input
              data-autofocus
              value={newName}
              onChange={e => { setNewName(e.target.value); setCreateError('') }}
              placeholder="e.g. Sam"
            />
          </Field>
          <Field label="Statement match" hint="To help find their transactions">
            <Input
              value={newUpi}
              onChange={e => { setNewUpi(e.target.value); setCreateError('') }}
              placeholder="Name or payment ID as it appears"
            />
          </Field>
          <Field label="Relationship">
            <Select value={newRel} onChange={e => setNewRel(e.target.value)}>
              <option value="">Relationship…</option>
              {RELATIONSHIPS.map(r => (
                <option key={r} value={r} className="capitalize">{RELATIONSHIP_LABELS[r] ?? r}</option>
              ))}
            </Select>
          </Field>
          {createError && <p role="alert" className="text-sm text-negative">{createError}</p>}
        </form>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete person?"
        description={`Remove "${deleteTarget?.name}" from People? This does not remove them from existing group memberships.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        onCancel={() => setDeleteTarget(null)}
        danger
      />
    </>
  )
}
