import { useEffect, useId, useRef, useState } from 'react'
import { Plus, Pencil, GitMerge, Check, X, ChevronRight } from 'lucide-react'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import TaxonomyHealth from './TaxonomyHealth.jsx'
import { Button, Card, IconButton, InlineError, Input, Select, Skeleton } from './ui'
import { couldnt } from '../lib/errors.js'
import { count } from '../lib/plural.js'
import { shortName, renamedWords } from '../lib/text.js'
import { cx } from './ui/cx.js'

// Category management (4.13): add / rename / merge subcategories under each
// top-level category. Top-level categories are fixed; subcategories are the
// grain users actually refine. Each category is one closed line until it is opened.
export default function CategorySettings() {
  const toast = useToast()
  const say = useChangeMessage()
  const [cats, setCats] = useState([])
  const [loading, setLoading] = useState(true)
  const [adding, setAdding] = useState(null)      // parent_id currently adding under
  const [addName, setAddName] = useState('')
  const [editing, setEditing] = useState(null)    // subcategory id being renamed
  const [editName, setEditName] = useState('')
  const [merging, setMerging] = useState(null)    // subcategory id being merged
  const [health, setHealth] = useState(null)
  const [loadError, setLoadError] = useState(null)
  // Which categories are open. It outlives every reload, a change's and an undo's.
  const [open, setOpen] = useState(() => new Set())
  const root = useRef(null)
  // The control to focus once it is drawn, by its data-focus.
  const focusNext = useRef(null)
  const listId = useId()

  useEffect(() => {
    if (!focusNext.current) return
    const target = root.current?.querySelector(`[data-focus="${focusNext.current}"]`)
    if (!target) return
    focusNext.current = null
    target.focus()
  })

  const toggle = id => setOpen(now => {
    const next = new Set(now)
    if (!next.delete(id)) next.add(id)
    return next
  })

  // Closing a form puts focus back on the button that opened it.
  function startAdding(parentId) {
    setAdding(parentId); setAddName('')
    focusNext.current = `add-field-${parentId}`
  }
  function stopAdding(parentId) {
    setAdding(null); setAddName('')
    focusNext.current = `add-${parentId}`
  }
  function startRenaming(sub) {
    setEditing(sub.id); setEditName(sub.name)
    focusNext.current = `rename-field-${sub.id}`
  }
  function stopRenaming(id) {
    setEditing(null); setEditName('')
    focusNext.current = `rename-${id}`
  }
  function startMerging(id) {
    setMerging(id)
    focusNext.current = `merge-field-${id}`
  }
  function stopMerging(id) {
    setMerging(null)
    focusNext.current = `merge-${id}`
  }

  async function load() {
    try {
      const [categories, tidy] = await Promise.all([api.get('/categories'), api.get('/categories/tidy-up')])
      setCats(categories)
      setHealth(tidy)
      setLoadError(null)
    } catch (e) {
      setLoadError(e)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { load() }, [])
  useOnUndone(() => load())

  const parents = cats.filter(c => c.parent_id === null)
  const subsOf = pid => cats.filter(c => c.parent_id === pid)

  async function addSub(parentId) {
    const name = addName.trim()
    if (!name) return
    try {
      const made = await api.post('/categories/subcategories', { parent_id: parentId, name })
      stopAdding(parentId)
      await load()
      say(`Added "${shortName(name)}"`, made?.change_id)
    } catch (e) {
      toast(couldnt('add', e), 'error')
    }
  }

  async function renameSub(id, was) {
    const name = editName.trim()
    if (!name) return
    try {
      const renamed = await api.patch(`/categories/subcategories/${id}`, { name })
      stopRenaming(id)
      await load()
      say(renamedWords(was, name), renamed?.change_id)
    } catch (e) {
      toast(couldnt('rename', e), 'error')
    }
  }

  async function mergeSub(sourceId, targetId) {
    const named = id => shortName(cats.find(c => c.id === id)?.name)
    try {
      const { moved, change_id: change } = await api.post(`/categories/subcategories/${sourceId}/merge`, { target_id: targetId })
      setMerging(null)
      // Its row goes with it: the category it was in takes the focus.
      focusNext.current = `category-${cats.find(c => c.id === sourceId)?.parent_id}`
      await load()
      say(`Merged "${named(sourceId)}" into "${named(targetId)}" - ${count(moved, 'transaction')} moved`, change, { type: 'info' })
    } catch (e) {
      toast(couldnt('merge', e), 'error')
    }
  }

  if (loading) return <Skeleton lines={3} label="Loading your categories" />
  if (loadError && cats.length === 0) return <InlineError what="your categories" error={loadError} onRetry={load} />

  return (
    <div ref={root} className="space-y-5">
      <div>
        <h2 className="mb-1 text-base font-medium text-ink">Categories</h2>
        <p className="max-w-xl text-sm text-muted">
          Refine the subcategories of your categories. Rename one and
          the change follows every transaction already using it; merge two to fold their
          transactions together.
        </p>
      </div>

      {/* A reload that failed (after a merge, say) leaves the list as it was, which may be out of date: say so. */}
      {loadError && <InlineError what="your categories" error={loadError} onRetry={load} />}

      <TaxonomyHealth health={health} categories={cats} onChanged={load} />

      <Card padded={false} className="divide-y divide-rule overflow-hidden">
        {parents.map(parent => {
          const subs = subsOf(parent.id)
          const isOpen = open.has(parent.id)
          const panel = `${listId}-${parent.id}`
          return (
            <div key={parent.id}>
              <h3 className="text-base">
                <button
                  type="button"
                  data-focus={`category-${parent.id}`}
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? panel : undefined}
                  onClick={() => toggle(parent.id)}
                  className="flex min-h-11 w-full items-center gap-2 px-4 py-2 text-left focus-visible:-outline-offset-2"
                >
                  <ChevronRight aria-hidden="true" size={16} className={cx('shrink-0 text-muted', isOpen && 'rotate-90')} />
                  <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                    <span className="font-medium text-ink">{parent.name}</span>
                    {' '}
                    <span className="text-sm text-muted">
                      {subs.length ? count(subs.length, 'subcategory', 'subcategories') : 'No subcategories'}
                    </span>
                  </span>
                </button>
              </h3>

              {isOpen && (
                <div id={panel} className="divide-y divide-rule border-t border-rule">
                  {subs.map(sub => (
                    <div key={sub.id} className="flex items-center gap-2 py-2 pl-10 pr-3">
                      {editing === sub.id ? (
                        <>
                          <div className="min-w-0 flex-1">
                            <Input
                              data-focus={`rename-field-${sub.id}`}
                              aria-label={`New name for ${sub.name}`}
                              value={editName}
                              onChange={e => setEditName(e.target.value)}
                              onKeyDown={e => { if (e.key === 'Enter') renameSub(sub.id, sub.name); if (e.key === 'Escape') stopRenaming(sub.id) }}
                            />
                          </div>
                          <IconButton size="sm" icon={Check} label="Save name" onClick={() => renameSub(sub.id, sub.name)} />
                          <IconButton size="sm" icon={X} label="Cancel rename" onClick={() => stopRenaming(sub.id)} />
                        </>
                      ) : merging === sub.id ? (
                        <>
                          <span className="text-sm text-muted">Merge <span className="text-ink">{sub.name}</span> into</span>
                          <div className="min-w-0 flex-1">
                            <Select
                              data-focus={`merge-field-${sub.id}`}
                              aria-label={`Merge ${sub.name} into`}
                              defaultValue=""
                              onChange={e => e.target.value && mergeSub(sub.id, e.target.value)}
                              onKeyDown={e => { if (e.key === 'Escape') stopMerging(sub.id) }}
                            >
                              <option value="" disabled>Choose target…</option>
                              {subs.filter(s => s.id !== sub.id).map(s => (
                                <option key={s.id} value={s.id}>{s.name}</option>
                              ))}
                            </Select>
                          </div>
                          <IconButton size="sm" icon={X} label="Cancel merge" onClick={() => stopMerging(sub.id)} />
                        </>
                      ) : (
                        <>
                          <span className="min-w-0 flex-1 text-sm text-ink">{sub.name}</span>
                          <IconButton
                            size="sm"
                            icon={Pencil}
                            data-focus={`rename-${sub.id}`}
                            label={`Rename ${sub.name}`}
                            onClick={() => startRenaming(sub)}
                          />
                          {subs.length > 1 && (
                            <IconButton
                              size="sm"
                              icon={GitMerge}
                              data-focus={`merge-${sub.id}`}
                              label={`Merge ${sub.name} into another subcategory`}
                              onClick={() => startMerging(sub.id)}
                            />
                          )}
                        </>
                      )}
                    </div>
                  ))}
                  {adding === parent.id ? (
                    <div className="flex items-center gap-2 py-2 pl-10 pr-3">
                      <div className="min-w-0 flex-1">
                        <Input
                          data-focus={`add-field-${parent.id}`}
                          aria-label={`New subcategory in ${parent.name}`}
                          value={addName}
                          onChange={e => setAddName(e.target.value)}
                          onKeyDown={e => { if (e.key === 'Enter') addSub(parent.id); if (e.key === 'Escape') stopAdding(parent.id) }}
                          placeholder="New subcategory"
                        />
                      </div>
                      <IconButton size="sm" icon={Check} label="Save new subcategory" onClick={() => addSub(parent.id)} />
                      <IconButton size="sm" icon={X} label="Cancel adding" onClick={() => stopAdding(parent.id)} />
                    </div>
                  ) : (
                    <div className="py-1.5 pl-7 pr-3">
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Plus}
                        data-focus={`add-${parent.id}`}
                        aria-label={`Add a subcategory to ${parent.name}`}
                        onClick={() => startAdding(parent.id)}
                      >
                        Add
                      </Button>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        })}
      </Card>
    </div>
  )
}
