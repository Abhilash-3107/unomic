import { useRef, useState } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))

import CategoryBox from './CategoryBox.jsx'

const TREE = [
  { id: 1, name: 'Food & Dining', parent_id: null },
  { id: 2, name: 'Transport', parent_id: null },
  { id: 3, name: 'Uncategorized', parent_id: null },
  { id: 4, name: 'Groceries', parent_id: 1 },
  { id: 5, name: 'Fuel', parent_id: 2 },
]
const SUGGESTIONS = [
  { category: 'Transport', subcategory: 'Fuel', reason: 'You chose this 2 times for KIOSK' },
  { category: 'Food & Dining', subcategory: null },
]

// A page with a button that opens the box, and something after it.
function Host({ onPick, onClose, ...props }) {
  const [open, setOpen] = useState(false)
  const button = useRef(null)
  const close = () => { onClose?.(); setOpen(false) }
  return (
    <>
      <button ref={button} type="button" onClick={() => setOpen(true)}>Change</button>
      <button type="button">Next on the page</button>
      {open && (
        <CategoryBox
          anchor={button.current}
          title="Category for KIOSK"
          onPick={label => { onPick(label); setOpen(false) }}
          onClose={close}
          {...props}
        />
      )}
    </>
  )
}

async function setup(props = {}) {
  const handlers = { onPick: vi.fn(), onClose: vi.fn() }
  const user = userEvent.setup()
  render(<Host {...handlers} {...props} />)
  await user.click(screen.getByRole('button', { name: 'Change' }))
  await act(async () => {})
  return { ...handlers, user, box: screen.getByRole('dialog', { name: 'Category for KIOSK' }) }
}
const names = box => within(box).getAllByRole('option').map(o => o.getAttribute('aria-label'))
const active = box => {
  const id = within(box).getByRole('combobox').getAttribute('aria-activedescendant')
  return id && document.getElementById(id).getAttribute('aria-label')
}

describe('CategoryBox', () => {
  beforeEach(() => { mockApi.get.mockReset().mockResolvedValue(TREE) })
  afterEach(() => { delete window.matchMedia })

  it('lists the suggestions first with their reasons, then every category, and never Uncategorized', async () => {
    const { box } = await setup({ suggestions: SUGGESTIONS })
    expect(names(box)).toEqual([
      'Transport > Fuel', 'Food & Dining',
      'Food & Dining', 'Food & Dining > Groceries', 'Transport', 'Transport > Fuel',
    ])
    expect(within(box).getByRole('group', { name: 'Suggestions' })).toHaveTextContent('You chose this 2 times for KIOSK')
  })

  it('picks with one click', async () => {
    const { user, box, onPick } = await setup({ suggestions: SUGGESTIONS })
    await user.click(within(box).getAllByRole('option', { name: 'Transport > Fuel' })[0])
    expect(onPick.mock.calls).toEqual([[{ category: 'Transport', subcategory: 'Fuel' }]])
  })

  it('takes the keyboard to the search, and picks nothing until something is highlighted', async () => {
    const { user, box, onPick } = await setup({ suggestions: SUGGESTIONS })
    expect(within(box).getByRole('combobox', { name: 'Search categories' })).toHaveFocus()
    await user.keyboard('{Enter}')
    expect(onPick).not.toHaveBeenCalled()
    await user.keyboard('{ArrowDown}')
    expect(active(box)).toBe('Transport > Fuel')
    await user.keyboard('{ArrowUp}')
    expect(active(box)).toBe('Transport > Fuel')
    expect(within(box).getAllByRole('option').at(-1)).toHaveAttribute('aria-selected', 'true')
    await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
    expect(onPick.mock.calls).toEqual([[{ category: 'Food & Dining', subcategory: null }]])
  })

  it('narrows to what is typed and picks the best match with Enter', async () => {
    const { user, box, onPick } = await setup({ suggestions: SUGGESTIONS })
    await user.keyboard('groc')
    expect(names(box)).toEqual(['Food & Dining > Groceries'])
    await user.keyboard('{Enter}')
    expect(onPick.mock.calls).toEqual([[{ category: 'Food & Dining', subcategory: 'Groceries' }]])
  })

  it('says when nothing matches, and Enter does nothing', async () => {
    const { user, box, onPick } = await setup()
    await user.keyboard('zzz{Enter}')
    expect(within(box).getByText('No category matches "zzz".')).toBeInTheDocument()
    expect(onPick).not.toHaveBeenCalled()
  })

  it('marks the category it has now', async () => {
    const { box } = await setup({ value: { category: 'Food & Dining', subcategory: 'Groceries' } })
    expect(within(box).getAllByRole('option').filter(o => o.getAttribute('aria-current')).map(o => o.getAttribute('aria-label')))
      .toEqual(['Food & Dining > Groceries'])
  })

  it('gives the keyboard back on Escape', async () => {
    const { user, onClose } = await setup()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Change' })).toHaveFocus()
  })

  it('closes on a press outside, without taking the keyboard from what was pressed', async () => {
    const { user, onClose } = await setup()
    await user.click(screen.getByRole('button', { name: 'Next on the page' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Next on the page' })).toHaveFocus()
  })

  it('holds what it is given under the choices, in reach of Tab; Tab past it goes back to the button', async () => {
    const { user, box } = await setup({ children: <button type="button">Open</button> })
    await user.tab()
    expect(within(box).getByRole('button', { name: 'Open' })).toHaveFocus()
    await user.tab()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('button', { name: 'Change' })).toHaveFocus()
  })

  it('keeps its keys from the page behind it', async () => {
    const heard = vi.fn()
    window.addEventListener('keydown', heard)
    try {
      const { user } = await setup({ children: <button type="button">Open</button> })
      heard.mockClear()
      await user.keyboard('s{Tab}z')
      expect(heard).not.toHaveBeenCalled()
    } finally {
      window.removeEventListener('keydown', heard)
    }
  })

  it('says the categories did not load, keeps the suggestions, and tries again', async () => {
    mockApi.get.mockRejectedValueOnce(new Error('no')).mockResolvedValue(TREE)
    const { user, box } = await setup({ suggestions: SUGGESTIONS })
    expect(within(box).getByRole('alert')).toHaveTextContent("Couldn't load the categories")
    expect(names(box)).toHaveLength(2)
    await user.click(within(box).getByRole('button', { name: 'Retry' }))
    await act(async () => {})
    expect(names(box)).toHaveLength(6)
  })

  it('is a sheet on a phone, which leaves the on-screen keyboard down', async () => {
    window.matchMedia = query => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })
    const { user, box, onPick } = await setup({ suggestions: SUGGESTIONS, children: <button type="button">Open</button> })
    expect(box).toHaveAttribute('data-side', 'bottom')
    expect(within(box).getByRole('combobox')).not.toHaveFocus()
    expect(within(box).getByRole('button', { name: 'Open' })).toBeInTheDocument()
    await user.click(within(box).getAllByRole('option')[0])
    expect(onPick.mock.calls).toEqual([[{ category: 'Transport', subcategory: 'Fuel' }]])
  })
})
