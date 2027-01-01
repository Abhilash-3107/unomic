import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { api } from '../lib/api.js'
import { useChangeMessage } from '../lib/undo.js'
import GroupCard from '../components/GroupCard.jsx'
import ConfirmDialog from '../components/ConfirmDialog.jsx'
import { Button, Dialog, EmptyState, Field, InlineError, Input, SearchInput, Skeleton } from '../components/ui'
import { count } from '../lib/plural.js'
import { useLoad } from '../lib/useLoad.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'
import { SEARCH_FROM } from '../lib/listSearch.js'

// The Groups view of People: the group cards, searchable once there are many, and the form
// for a new one, opened from the page's header. A link with ?group=<id>
// (from a person's balance) opens that group's card and brings it into view.
export default function Groups({ onSubtitle, addOpen, onCloseAdd, addButton }) {
  const location = useLocation()
  const [params] = useSearchParams()
  const openId = params.get('group')
  const listRef = useRef(null)
  const say = useChangeMessage()
  const [search, setSearch] = useState('')
  const [newName, setNewName] = useState('')
  const [createError, setCreateError] = useState('')
  const [creating, setCreating] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState(null)
  const [deleteError, setDeleteError] = useState('')

  // Every group is asked for once and the search box filters them here, so a card that is
  // searched away keeps what it had open.
  const { data, error, reload, setData } = useLoad(useCallback(() => api.get('/groups'), []))
  const groups = data ?? []
  const searchable = groups.length >= SEARCH_FROM
  const wanted = searchable ? search.trim().toLowerCase() : ''
  const matches = g => g.name.toLowerCase().includes(wanted)
  // A search goes with its box, so a list that grows again is not found still filtered.
  useEffect(() => { if (!searchable) setSearch('') }, [searchable])

  const listed = data != null
  const total = data?.length
  useEffect(() => {
    // An empty list says so itself.
    onSubtitle?.(total ? count(total, 'group') : null)
  }, [total, onSubtitle])
  // A linked group is shown whatever was being searched for, then brought into view.
  const [linked, setLinked] = useState(null)
  useEffect(() => {
    if (!listed || !openId) return
    setSearch('')
    setLinked({ id: openId })
  }, [listed, openId, location.key])
  useEffect(() => {
    if (linked) listRef.current?.querySelector(`[data-group-id="${CSS.escape(linked.id)}"]`)?.scrollIntoView({ block: 'nearest' })
  }, [linked])

  // Where focus goes once a deleted group has left, its card with it.
  const focusAfterDelete = useRef(null)
  const searchRef = useRef(null)
  // A card to hold focus, once a new name has cleared the search that would have hidden it.
  const focusRenamed = useRef(null)
  const card = id => [...(listRef.current?.querySelectorAll('[data-group-id]') ?? [])].find(el => el.dataset.groupId === id)
  useEffect(() => {
    if (focusRenamed.current) {
      card(focusRenamed.current)?.querySelector('[aria-label^="Edit "]')?.focus()
      focusRenamed.current = null
    }
    const target = focusAfterDelete.current
    if (!target || groups.some(g => g.id === target.gone)) return
    focusAfterDelete.current = null
    ;(card(target.next)?.querySelector('button') ?? searchRef.current ?? addButton.current)?.focus()
  })

  function merge(updated) {
    const before = groups.find(g => g.id === updated.id)
    if (before && !matches({ ...before, ...updated })) {
      setSearch('')
      focusRenamed.current = updated.id
    }
    setData(gs => (gs ?? []).map(x => (x.id === updated.id ? { ...x, ...updated } : x)))
  }

  // Closed, the form keeps what was typed and forgets the refusal. Not while it saves: the
  // answer would then close, and empty, whatever form had been opened since.
  function closeAdd() {
    if (creating) return
    setCreateError('')
    onCloseAdd()
  }

  async function createGroup(e) {
    e.preventDefault()
    if (!newName.trim()) return
    setCreating(true)
    setCreateError('')
    try {
      const made = await api.post('/groups', { name: newName.trim() })
      setNewName('')
      setSearch('')
      onCloseAdd()
      reload()
      say(`Created "${shortName(newName.trim())}"`, made?.change_id)
    } catch (e) {
      // Shown in the form beside the field that caused it, e.g. a name that already exists.
      setCreateError(e.status && e.status < 500 ? e.message : couldnt('create it', e))
    } finally {
      setCreating(false)
    }
  }

  async function confirmDelete() {
    if (!deleteTarget) return
    try {
      const removed = await api.delete(`/groups/${deleteTarget.id}`)
      const shown = groups.filter(matches)
      const at = shown.findIndex(g => g.id === deleteTarget.id)
      focusAfterDelete.current = { gone: deleteTarget.id, next: (shown[at + 1] ?? shown[at - 1])?.id }
      setData(gs => (gs ?? []).filter(g => g.id !== deleteTarget.id))
      say(`Deleted "${shortName(deleteTarget.name)}"`, removed?.change_id, { type: 'info' })
      setDeleteTarget(null)
    } catch (e) {
      // The reason (a closed month, say) is shown in the dialog the person is looking at.
      setDeleteError(couldnt('delete it', e))
    }
  }

  return (
    <>
      {searchable && (
        <SearchInput
          ref={searchRef}
          value={search}
          onChange={e => setSearch(e.target.value)}
          onClear={() => setSearch('')}
          aria-label="Search groups"
          placeholder="Search groups…"
          className="mb-4"
        />
      )}

      {/* Group list */}
      {error ? (
        <InlineError what="your groups" error={error} onRetry={reload} />
      ) : data == null ? (
        <Skeleton label="Loading your groups…" lines={3} />
      ) : groups.length === 0 ? (
        <EmptyState
          title="No groups yet"
          description="Create a group to organise related transactions: trips, shared expenses, recurring splits."
        />
      ) : (
        <div ref={listRef} className="flex flex-col gap-3">
          {!groups.some(matches) && <p className="text-base text-muted">No group matches.</p>}
          {groups.map(g => (
            <div key={g.id === openId ? `${g.id}:${location.key}` : g.id} hidden={!matches(g)}>
              <GroupCard
                group={g}
                defaultOpen={g.id === openId}
                onDelete={g => { setDeleteError(''); setDeleteTarget(g) }}
                onUpdate={merge}
              />
            </div>
          ))}
        </div>
      )}

      <Dialog
        open={addOpen}
        title="New group"
        onClose={closeAdd}
        footer={(
          <>
            <Button onClick={closeAdd} disabled={creating}>Cancel</Button>
            <Button type="submit" form="new-group" variant="primary" icon={Plus} loading={creating} disabled={!newName.trim()}>
              {creating ? 'Creating…' : 'Create group'}
            </Button>
          </>
        )}
      >
        <form id="new-group" onSubmit={createGroup} className="space-y-3">
          <Field label="Name">
            <Input
              data-autofocus
              value={newName}
              onChange={e => { setNewName(e.target.value); setCreateError('') }}
              placeholder="e.g. Weekend trip"
            />
          </Field>
          {createError && <p role="alert" className="text-sm text-negative">{createError}</p>}
        </form>
      </Dialog>

      <ConfirmDialog
        open={!!deleteTarget}
        title="Delete group?"
        description={`This will delete "${deleteTarget?.name}" and remove all its member associations.`}
        confirmLabel="Delete"
        onConfirm={confirmDelete}
        error={deleteError}
        onCancel={() => { setDeleteTarget(null); setDeleteError('') }}
        danger
      />
    </>
  )
}
