import { useRef, useState } from 'react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { act, cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))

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
  beforeEach(() => { toast.mockReset(); mockApi.get.mockReset().mockResolvedValue(TREE) })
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

  describe('while the pick is being saved', () => {
    const later = () => { let settle; const promise = new Promise((resolve, reject) => { settle = { resolve, reject } }); return { promise, ...settle } }
    // A page that leaves the box up until it takes it away itself.
    const Page = ({ save, onClose, ...props }) => {
      const anchor = useRef(null)
      const [ready, setReady] = useState(false)
      return (
        <>
          <button ref={anchor} type="button" onClick={() => setReady(true)}>Change</button>
          {ready && <CategoryBox anchor={anchor.current} title="Category for KIOSK" suggestions={SUGGESTIONS} onPick={save} onClose={() => { onClose(); setReady(false) }} {...props} />}
        </>
      )
    }
    async function open(save, props) {
      const onClose = vi.fn()
      const user = userEvent.setup()
      render(<Page save={save} onClose={onClose} {...props} />)
      await user.click(screen.getByRole('button', { name: 'Change' }))
      await act(async () => {})
      return { user, onClose, box: screen.getByRole('dialog') }
    }

    it('stays, takes no second pick, and what it holds is off', async () => {
      const save = vi.fn(() => new Promise(() => {}))
      const more = vi.fn()
      const { user, onClose, box } = await open(save, { children: <button type="button" onClick={more}>Open</button> })
      await user.dblClick(within(box).getAllByRole('option')[0])
      await user.keyboard('{ArrowDown}{Enter}')
      await user.click(within(box).getByRole('button', { name: 'Open' }))
      expect(save).toHaveBeenCalledTimes(1)
      expect(more).not.toHaveBeenCalled()
      expect(onClose).not.toHaveBeenCalled()
      expect(within(box).getByRole('listbox')).toHaveAttribute('aria-busy', 'true')
    })

    it.each([
      ['Escape', false, user => user.keyboard('{Escape}')],
      ['Close on a phone', true, user => user.click(screen.getByRole('button', { name: 'Close' }))],
    ])('goes with %s while the save runs on, and a failure is then a message', async (_name, phone, close) => {
      if (phone) window.matchMedia = query => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })
      const first = later()
      const { user, onClose, box } = await open(() => first.promise)
      await user.click(within(box).getAllByRole('option')[0])
      await close(user)
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(toast).not.toHaveBeenCalled()
      await act(async () => { first.reject(Object.assign(new Error('That month is closed.'), { status: 409 })) })
      expect(toast.mock.calls).toEqual([['Category for KIOSK was not saved. That month is closed.', 'error', { duration: 0 }]])
    })

    it('has no Close on a phone while it asks a question, which has its own way out', async () => {
      window.matchMedia = query => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} })
      await open(undefined, { question: <button type="button">Skip</button> })
      expect(screen.queryByRole('button', { name: 'Close' })).toBeNull()
      expect(screen.getByRole('button', { name: 'Skip' })).toBeInTheDocument()
    })

    it('says a failure as a message when the whole page has gone', async () => {
      const first = later()
      const { user, box } = await open(() => first.promise)
      await user.click(within(box).getAllByRole('option')[0])
      cleanup()
      await act(async () => { first.reject(Object.assign(new Error('x'), { status: 500 })) })
      expect(toast.mock.calls[0][0]).toBe('Category for KIOSK was not saved.')
    })

    it('says in the box why it was not saved, and takes another pick', async () => {
      const first = later()
      const save = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue()
      const { user, box } = await open(save)
      await user.keyboard('fuel{Enter}')
      await act(async () => { first.reject(Object.assign(new Error('That month is closed.'), { status: 409 })) })
      expect(within(box).getByRole('alert')).toHaveTextContent("Couldn't save that. That month is closed.")
      expect(within(box).getByRole('combobox')).toHaveValue('fuel')
      expect(within(box).getByRole('combobox')).toHaveFocus()
      await user.keyboard('{Enter}')
      expect(save).toHaveBeenCalledTimes(2)
      expect(within(box).queryByRole('alert')).toBeNull()
    })
  })

  it('offers to add what nothing matches, with the words typed', async () => {
    const onAdd = vi.fn()
    const { user, box } = await setup({ onAdd })
    expect(within(box).queryByRole('button', { name: 'Add a new category' })).toBeNull()
    await user.keyboard(' zzz ')
    await user.click(within(box).getByRole('button', { name: 'Add a new category' }))
    expect(onAdd.mock.calls).toEqual([['zzz']])
  })

  it('reads the reason with its suggestion', async () => {
    const { box } = await setup({ suggestions: SUGGESTIONS })
    expect(within(box).getAllByRole('option')[0]).toHaveAccessibleDescription('You chose this 2 times for KIOSK')
  })

  describe('in the window', () => {
    const real = Element.prototype.getBoundingClientRect
    const height = window.innerHeight
    afterEach(() => { Element.prototype.getBoundingClientRect = real; window.innerHeight = height })
    const put = rects => {
      Element.prototype.getBoundingClientRect = function rect() {
        const found = this.textContent === 'Change' ? rects.button : this.id === 'scroller' ? rects.scroller : null
        return found ? { left: 0, right: 90, width: 90, ...found } : real.call(this)
      }
    }

    it('stays a small box where neither side of its button has room for it, and covers the row', async () => {
      window.innerHeight = 450
      put({ button: { top: 200, bottom: 244 } })
      const tall = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(420)
      try {
        const { box } = await setup()
        expect(box).not.toHaveAttribute('data-side')
        expect([box.style.top, box.style.maxHeight]).toEqual(['22px', '434px'])
      } finally {
        tall.mockRestore()
      }
    })

    it('goes once its button is scrolled out of what the page shows, under a banner', async () => {
      const rects = { button: { top: 200, bottom: 244 }, scroller: { top: 52, bottom: 768 } }
      put(rects)
      const onClose = vi.fn()
      render(<div id="scroller" style={{ overflowY: 'auto' }}><Host onPick={vi.fn()} onClose={onClose} /></div>)
      await userEvent.click(screen.getByRole('button', { name: 'Change' }))
      await act(async () => {})
      await act(async () => { window.dispatchEvent(new Event('scroll')) })
      expect(onClose).not.toHaveBeenCalled()
      rects.button = { top: 2, bottom: 46 }
      await act(async () => { window.dispatchEvent(new Event('scroll')) })
      expect(onClose).toHaveBeenCalledTimes(1)
    })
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
