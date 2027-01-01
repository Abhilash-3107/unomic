import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check } from 'lucide-react'
import { api } from '../lib/api.js'
import { categoryOptions, labelOf, matchCategories } from '../lib/categoryOptions.js'
import { useLoad } from '../lib/useLoad.js'
import { useMediaQuery } from '../lib/useMediaQuery.js'
import CategoryIcon from './CategoryIcon.jsx'
import { Drawer, InlineError, SearchInput } from './ui'

const GAP = 4 // between the box and its button
const MARGIN = 8 // kept clear of the window's edges
const MIN_HEIGHT = 200
const loadCategories = () => api.get('/categories')
const sameLabel = (a, b) => a.category === b?.category && (a.subcategory || null) === (b?.subcategory || null)

// The search and, always open under it, the list: the suggestions, then every category with
// its subcategories. Typing leaves the best matches. One combobox, so the keyboard stays in
// the search while the arrows move through the list.
function Choices({ suggestions, value, onPick, autoFocus, className, listClassName }) {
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

  const pick = ({ category, subcategory }) => onPick({ category, subcategory: subcategory || null })

  function onKeyDown(e) {
    // Keys of an input-method composition are the composition's.
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const step = e.key === 'ArrowDown' ? active + 1 : Math.max(active, 0) - 1
      if (choices.length) setActive((step + choices.length) % choices.length)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (!e.repeat && choices[active]) pick(choices[active])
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
        // The search keeps the keyboard through the click.
        onMouseDown={e => e.preventDefault()}
        onClick={() => pick(option)}
        className={`flex min-h-10 cursor-pointer items-center gap-3 rounded-control px-3 py-1.5 pointer-coarse:min-h-11 ${i === active ? 'bg-active' : 'hover:bg-hover'}`}
      >
        {/* A subcategory stands under its category's name, where the icon leaves off. */}
        {sub ? <span className="w-[18px] shrink-0" /> : <CategoryIcon category={option.category} size={18} className="text-muted" />}
        <span className="min-w-0 flex-1">
          <span className={`block break-words text-ink ${inTree && !sub ? 'font-medium' : ''}`}>{sub ? option.subcategory : labelOf(option)}</span>
          {option.reason && <span className="block text-sm text-muted">{option.reason}</span>}
        </span>
        {current && <Check size={16} aria-hidden="true" className="shrink-0 text-muted" />}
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
        data-autofocus={autoFocus || undefined}
        onChange={e => { setQuery(e.target.value); setActive(e.target.value.trim() ? 0 : -1); if (list.current) list.current.scrollTop = 0 }}
        onKeyDown={onKeyDown}
        className="shrink-0"
      />
      <div ref={list} className={`-mx-2 mt-2 min-h-0 overflow-y-auto ${listClassName}`}>
        <ul id={listId} role="listbox" aria-label="Categories">
          {shown.map(section => (
            <li key={section.name} role="group" aria-label={section.name}>
              {shown.length > 1 && <p aria-hidden="true" className="px-3 pb-1 pt-2 text-sm text-muted">{section.name}</p>}
              <ul role="presentation">{section.options.map(option => row(option, section.tree))}</ul>
            </li>
          ))}
        </ul>
        {error && <InlineError compact what="the categories" error={error} onRetry={reload} className="px-3 py-2" />}
        {typed && !loading && !error && choices.length === 0 && (
          <p role="status" className="break-words px-3 py-2 text-muted">No category matches &quot;{typed}&quot;.</p>
        )}
      </div>
    </div>
  )
}

// Under the anchor, or above it where there is more room, and always inside the window. An
// anchor in the right half of the window lines up with the right edge, else with the left.
function place(el, anchor) {
  const from = anchor.getBoundingClientRect()
  const below = window.innerHeight - from.bottom - GAP - MARGIN
  const above = from.top - GAP - MARGIN
  el.style.maxHeight = ''
  const under = el.offsetHeight <= below || below >= above
  el.style.maxHeight = `${Math.max(MIN_HEIGHT, under ? below : above)}px`
  const left = from.left + from.width / 2 > window.innerWidth / 2 ? from.right - el.offsetWidth : from.left
  const top = under ? from.bottom + GAP : from.top - GAP - el.offsetHeight
  el.style.left = `${Math.max(MARGIN, Math.min(left, window.innerWidth - el.offsetWidth - MARGIN))}px`
  el.style.top = `${Math.max(MARGIN, Math.min(top, window.innerHeight - el.offsetHeight - MARGIN))}px`
}

// Drawn at the end of the page, so nothing around the anchor cuts it off, and it goes with the
// anchor when the page scrolls.
function Popover({ anchor, title, onClose, children }) {
  const titleId = useId()
  const box = useRef(null)
  const close = useRef(onClose)
  close.current = onClose

  // Every time, for what is in it may have changed its height.
  useLayoutEffect(() => { place(box.current, anchor) })

  useLayoutEffect(() => {
    const el = box.current
    ;(el.querySelector('[data-autofocus]') ?? el).focus({ preventScroll: true })
    const outside = event => { if (!el.contains(event.target) && !anchor.contains(event.target)) close.current() }
    const moved = event => {
      if (event.target instanceof Node && el.contains(event.target)) return
      const from = anchor.getBoundingClientRect()
      if (!anchor.isConnected || from.bottom < 0 || from.top > window.innerHeight) close.current()
      else place(el, anchor)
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
  }, [anchor])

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
 * - title: what it asks, and the box's name.
 * - suggestions: [{ category, subcategory, reason? }], listed first.
 * - value: { category, subcategory } it has now, marked in the list.
 * - onPick({ category, subcategory }): subcategory is null for a whole category. The page
 *   takes the box away.
 * - onClose: Escape, a press or the keyboard going elsewhere, Close on the sheet.
 * - children: a slot under the choices, always in sight.
 */
export default function CategoryBox({ anchor, title, suggestions = [], value = null, onPick, onClose, children }) {
  const phone = useMediaQuery('(max-width: 639px)')
  // The on-screen keyboard would cover the list: there the search waits to be tapped.
  const touch = useMediaQuery('(pointer: coarse)')

  // The keyboard was in the box, or is nowhere: it goes back to the anchor.
  useEffect(() => () => {
    if (document.activeElement === document.body) anchor.focus({ preventScroll: true })
  }, [anchor])

  const choices = (
    <Choices
      suggestions={suggestions}
      value={value}
      onPick={onPick}
      autoFocus={!touch}
      // The sheet cuts off what stands out of its body, as the ring round the search does.
      className={phone ? 'h-full pt-1' : ''}
      listClassName={phone ? 'flex-1' : 'h-72'}
    />
  )
  if (phone) {
    return (
      <Drawer open side="bottom" title={title} onClose={onClose} footer={children && <div className="w-full">{children}</div>} className="h-[85dvh]">
        {choices}
      </Drawer>
    )
  }
  return (
    <Popover anchor={anchor} title={title} onClose={onClose}>
      {choices}
      {children && <div className="-mx-4 shrink-0 border-t border-rule px-4 pt-2">{children}</div>}
    </Popover>
  )
}
