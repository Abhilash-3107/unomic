import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Loader2 } from 'lucide-react'
import { api } from '../lib/api.js'
import { categoryOptions, labelOf, matchCategories } from '../lib/categoryOptions.js'
import { useToast } from '../contexts/ToastContext.jsx'
import { couldnt, errorReason } from '../lib/errors.js'
import { appeared } from '../lib/strayPress.js'
import { useLoad } from '../lib/useLoad.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import CategoryIcon from './CategoryIcon.jsx'
import { Button, Drawer, InlineError, SearchInput } from './ui'

const GAP = 4 // between the box and its button
const MARGIN = 8 // kept clear of the window's edges
const loadCategories = () => api.get('/categories')
const sameLabel = (a, b) => a.category === b?.category && (a.subcategory || null) === (b?.subcategory || null)

// The search and, always open under it, the list: the suggestions, then every category with
// its subcategories. Typing leaves the best matches. One combobox, so the keyboard stays in
// the search while the arrows move through the list.
function Choices({ suggestions, value, onPick, onAdd, saving, error: refused, onTyped, autoFocus, className, listClassName }) {
  const { data: tree, error, loading, reload } = useLoad(loadCategories)
  const listId = useId()
  const list = useRef(null)
  const [query, setQuery] = useState('')
  // Nothing is highlighted until the arrows or a typed word do it, so the Enter that opened
  // the box cannot also answer.
  const [active, setActive] = useState(-1)
  const options = useMemo(() => categoryOptions(tree ?? []), [tree])
  const typed = query.trim()
  const sections = typed
    ? [{ name: 'Matching categories', options: matchCategories(options, typed) }]
    : [{ name: 'Suggestions', options: suggestions }, { name: 'All categories', options, tree: true }]
  const shown = sections.filter(s => s.options.length > 0)
  const choices = shown.flatMap(s => s.options)

  useEffect(() => {
    if (active >= 0) list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active])

  function pick({ category, subcategory }, i) {
    if (saving) return
    setActive(i)
    onPick({ category, subcategory: subcategory || null })
  }

  function onKeyDown(e) {
    // Keys of an input-method composition are the composition's.
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? active + 1 : Math.max(active, 0) - 1
      if (choices.length) setActive((step + choices.length) % choices.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (!e.repeat && choices[active]) pick(choices[active], active)
    }
  }

  let at = -1
  function row(option, inTree) {
    at += 1
    const i = at
    const sub = inTree && option.subcategory
    const current = sameLabel(option, value)
    return (
      <li
        key={i}
        id={`${listId}-${i}`}
        role="option"
        aria-label={labelOf(option)}
        aria-selected={i === active}
        aria-current={current || undefined}
        aria-describedby={option.reason ? `${listId}-${i}-why` : undefined}
        // The search keeps the keyboard through the click.
        onMouseDown={e => e.preventDefault()}
        onClick={() => pick(option, i)}
        className={`flex min-h-10 cursor-pointer items-center gap-3 rounded-control px-3 py-1.5 pointer-coarse:min-h-11 ${i === active ? 'bg-active' : 'hover:bg-hover'}`}
      >
        {/* A subcategory stands under its category's name, where the icon leaves off. */}
        {sub ? <span className="w-[18px] shrink-0" /> : <CategoryIcon category={option.category} size={18} className="text-muted" />}
        <span className="min-w-0 flex-1">
          <span className={`block break-words text-ink ${inTree && !sub ? 'font-medium' : ''}`}>{sub ? option.subcategory : labelOf(option)}</span>
          {option.reason && <span id={`${listId}-${i}-why`} className="block text-sm text-muted">{option.reason}</span>}
        </span>
        {saving && i === active && <Loader2 size={16} aria-hidden="true" className="shrink-0 animate-spin text-muted" />}
        {current && !(saving && i === active) && <Check size={16} aria-hidden="true" className="shrink-0 text-muted" />}
      </li>
    )
  }

  return (
    <div className={`flex min-h-0 flex-1 flex-col ${className}`}>
      <SearchInput
        role="combobox"
        aria-label="Search categories"
        aria-expanded="true"
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={choices[active] ? `${listId}-${active}` : undefined}
        autoComplete="off"
        placeholder="Search categories"
        maxLength={60}
        value={query}
        readOnly={saving}
        data-autofocus={autoFocus || undefined}
        onChange={e => {
          setQuery(e.target.value)
          setActive(e.target.value.trim() ? 0 : -1)
          onTyped()
          if (list.current) list.current.scrollTop = 0
        }}
        onKeyDown={onKeyDown}
        className="shrink-0"
      />
      {refused && <p role="alert" className="mt-2 shrink-0 break-words text-sm text-negative">{couldnt('save that', refused)}</p>}
      <div ref={list} className={`-mx-2 mt-2 min-h-0 overflow-y-auto ${listClassName}`}>
        <ul id={listId} role="listbox" aria-label="Categories" aria-busy={saving || undefined}>
          {shown.map(section => (
            <li key={section.name} role="group" aria-label={section.name}>
              {shown.length > 1 && <p aria-hidden="true" className="px-3 pb-1 pt-2 text-sm text-muted">{section.name}</p>}
              <ul role="presentation">{section.options.map(option => row(option, section.tree))}</ul>
            </li>
          ))}
        </ul>
        {error && <InlineError compact what="the categories" error={error} onRetry={reload} className="px-3 py-2" />}
        {typed && !loading && !error && choices.length === 0 && (
          <div className="px-3 py-2">
            <p role="status" className="break-words text-muted">No category matches &quot;{typed}&quot;.</p>
            {onAdd && <Button size="sm" className="mt-3" disabled={saving} onClick={() => onAdd(typed)}>Add a new category</Button>}
          </div>
        )}
      </div>
    </div>
  )
}

// Under or above `beside` (the row the anchor is in) where all of the box fits there, so what
// the row says stays in sight; else under or above the anchor; else, in a short window, over
// them, for a list of two lines is no use. Always inside the window. An anchor in the right half
// of the window lines up with the right edge, else with the left.
function place(el, anchor, beside) {
  const button = anchor.getBoundingClientRect()
  const room = window.innerHeight - 2 * MARGIN
  el.style.maxHeight = `${room}px`
  const { offsetHeight: height, offsetWidth: width } = el
  const under = rect => rect.bottom + GAP
  const above = rect => rect.top - GAP - height
  const tops = [beside?.getBoundingClientRect(), button].filter(Boolean).flatMap(rect => [under(rect), above(rect)])
  const fits = top => top >= MARGIN && top + height <= MARGIN + room
  const top = tops.find(fits) ?? Math.max(MARGIN, Math.min(under(button), MARGIN + room - height))
  const left = button.left + button.width / 2 > window.innerWidth / 2 ? button.right - width : button.left
  el.style.left = `${Math.max(MARGIN, Math.min(left, window.innerWidth - width - MARGIN))}px`
  el.style.top = `${top}px`
}

// Whether what scrolls around it still shows any of it: one under a banner is out of sight.
function inSight(anchor) {
  if (!anchor.isConnected) return false
  const { top, bottom } = anchor.getBoundingClientRect()
  let [from, to] = [0, window.innerHeight]
  for (let up = anchor.parentElement; up; up = up.parentElement) {
    if (['', 'visible'].includes(getComputedStyle(up).overflowY)) continue
    const edges = up.getBoundingClientRect()
    from = Math.max(from, edges.top)
    to = Math.min(to, edges.bottom)
  }
  return bottom > from && top < to
}

// Drawn at the end of the page, so nothing around the anchor cuts it off, and it goes with the
// anchor when the page scrolls.
function Popover({ anchor, beside, title, onClose, onLeave, children }) {
  const titleId = useId()
  const box = useRef(null)
  const close = useRef(onClose)
  close.current = onClose
  const leave = useRef(onLeave)
  leave.current = onLeave

  // Every time, for what is in it may have changed its height.
  useLayoutEffect(() => { place(box.current, anchor, beside) })

  useLayoutEffect(() => {
    const el = box.current
    ;(el.querySelector('[data-autofocus]') ?? el).focus({ preventScroll: true })
    const outside = event => { if (!el.contains(event.target) && !anchor.contains(event.target)) leave.current() }
    const moved = event => {
      if (event.target instanceof Node && el.contains(event.target)) return
      if (inSight(anchor)) place(el, anchor, beside)
      else close.current()
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    window.addEventListener('resize', moved)
    window.addEventListener('scroll', moved, true)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
      window.removeEventListener('resize', moved)
      window.removeEventListener('scroll', moved, true)
    }
  }, [anchor, beside])

  function onKeyDown(e) {
    // The page's own shortcuts do not act under it. Cmd and Ctrl ones are the app's.
    if (!e.metaKey && !e.ctrlKey) e.stopPropagation()
    if (e.key === 'Escape' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      onClose()
    } else if (e.key === 'Tab') {
      // It stands at the end of the page, so Tab out of it goes to the button that opened it.
      const stops = [...box.current.querySelectorAll('input, select, textarea, button, a[href]')].filter(el => !el.disabled && el.tabIndex >= 0)
      if (document.activeElement !== (e.shiftKey ? stops[0] : stops.at(-1))) return
      e.preventDefault()
      anchor.focus({ preventScroll: true })
      onClose()
    }
  }

  return createPortal(
    <div
      ref={box}
      role="dialog"
      aria-labelledby={titleId}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="fixed z-dropdown flex w-80 max-w-[calc(100vw-1rem)] flex-col rounded-panel border border-border bg-surface px-4 pb-2 pt-3 text-ink shadow-popover focus:outline-none motion-safe:animate-fade"
    >
      <h2 id={titleId} className="mb-3 line-clamp-2 shrink-0 break-words text-base font-medium">{title}</h2>
      {children}
    </div>,
    document.body,
  )
}

/**
 * A small box to pick a category or subcategory in, at the thing it is about. One pick
 * answers: there is no Save. On a phone it is a sheet from the bottom.
 *
 *   {open && <CategoryBox anchor={button} title="Category for Meadow Bakery" onPick={save} onClose={close} />}
 *
 * - anchor: the element it opens at. It gets the keyboard back when the box goes; the page may
 *   move it on from there. A press on it does not close the box, so its own click can.
 * - beside: the row the anchor is in, left in sight where there is room.
 * - title: what it asks, and the box's name.
 * - suggestions: [{ category, subcategory, reason? }], listed first.
 * - value: { category, subcategory } it has now, marked in the list.
 * - onPick({ category, subcategory }): saves it, and returns a promise. Subcategory is null for
 *   a whole category. Until the promise settles the box is busy: it takes no other pick, and
 *   `children` and `onAdd` are off. Rejected, the box says why and takes another pick; if it has
 *   gone by then, a message says it. Resolved, the page takes the box away, or leaves it up with
 *   something else to ask in `children`.
 * - onClose: Escape, a press or the keyboard going elsewhere, Close on the sheet. While it saves
 *   too: the save goes on, and the page says how it ended if it went well.
 * - onAdd(words): offered where no category matches what was typed.
 * - children: a slot under the choices, always in sight.
 * - question: after a pick, something to ask in place of the choices. `title` is then its title,
 *   and it has its own way out: the sheet shows no Close.
 */
export default function CategoryBox({
  anchor, beside = null, title, suggestions = [], value = null, onPick, onClose, onAdd, question, children,
}) {
  const phone = useMediaQuery('(max-width: 639px)')
  // The on-screen keyboard would cover the list: there the search waits to be tapped.
  const touch = useMediaQuery('(pointer: coarse)')
  const toast = useToast()
  const [saving, setSaving] = useState(false)
  const [refused, setRefused] = useState(null)
  // Two presses can come before the first one is drawn.
  const busy = useRef(false)

  // A press that closed it from outside has done what it was for: the next one counts too.
  const left = useRef(false)
  const here = useRef(false)
  useEffect(() => {
    here.current = true
    appeared()
    return () => {
      here.current = false
      if (!left.current) appeared()
    }
  }, [])

  // The keyboard was in the box, or is nowhere: it goes back to the anchor.
  useEffect(() => () => {
    if (document.activeElement === document.body) anchor.focus({ preventScroll: true })
  }, [anchor])

  async function pick(label) {
    if (busy.current) return
    busy.current = true
    setSaving(true)
    setRefused(null)
    try {
      await onPick(label)
    } catch (e) {
      if (here.current) setRefused(e)
      else toast(`${title} was not saved. ${errorReason(e)}`.trim(), 'error', { duration: 0 })
    } finally {
      busy.current = false
      setSaving(false)
    }
  }
  const held = children && <fieldset disabled={saving} className="w-full min-w-0">{children}</fieldset>

  const choices = question ?? (
    <Choices
      suggestions={suggestions}
      value={value}
      onPick={pick}
      onAdd={onAdd}
      saving={saving}
      error={refused}
      onTyped={() => setRefused(null)}
      autoFocus={!touch}
      // The sheet cuts off what stands out of its body, as the ring round the search does.
      className={phone ? 'h-full pt-1' : ''}
      listClassName={phone ? 'flex-1' : 'h-72'}
    />
  )
  if (phone) {
    return (
      <Drawer open side="bottom" title={title} onClose={onClose} closable={!question} footer={!question && held} className={question ? undefined : 'h-[85dvh]'}>
        {choices}
      </Drawer>
    )
  }
  return (
    <Popover anchor={anchor} beside={beside} title={title} onClose={onClose} onLeave={() => { left.current = true; onClose() }}>
      {choices}
      {!question && held && <div className="-mx-4 shrink-0 border-t border-rule px-4 pt-2">{held}</div>}
    </Popover>
  )
}
