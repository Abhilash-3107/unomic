import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const toast = vi.fn()
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toast,
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import UserRules from './UserRules.jsx'

const TREE = [
  { id: 'food', name: 'Food & Dining', parent_id: null },
  { id: 'groc', name: 'Groceries', parent_id: 'food' },
]
const RULE = {
  id: 'r1', pattern: 'zepto', category: 'Food & Dining', subcategory: 'Groceries', merchant: null, enabled: true,
}
const PREVIEW = {
  matches: 3, relabel: 1, unlabeled: 1, unchanged: 0, protected: 1,
  sample: [{ id: 't1', txn_date: '2026-10-01', amount: 420, debit_credit: 'debit', raw_description: 'UPI/ZEPTO/1', category: 'Shopping' }],
}

function renderRules() {
  return render(<PrivacyProvider><UserRules /></PrivacyProvider>)
}

const ADD = 'Add rule'
const openForm = () => fireEvent.click(screen.getByRole('button', { name: ADD }))

async function fillDraft() {
  if (!screen.queryByLabelText(/When the transaction mentions/)) openForm()
  fireEvent.change(screen.getByLabelText(/When the transaction mentions/), { target: { value: 'zepto' } })
  // CategoryPicker loads the taxonomy asynchronously; pick once it's there.
  await screen.findByRole('option', { name: 'Food & Dining' })
  fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'Food & Dining' } })
}

describe('UserRules', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    let added = 0
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : []))
    mockApi.post.mockImplementation(path => {
      if (path === '/rules/preview') return Promise.resolve(PREVIEW)
      if (path === '/rules') return Promise.resolve({ ...RULE, id: `r${++added}` })
      return Promise.resolve({ relabeled: 1, labeled: 1, protected: 1, unchanged: 0 })
    })
  })

  it('previews what a rule would change before saving', async () => {
    renderRules()
    await fillDraft()
    await waitFor(() => expect(screen.getByText(/Matches 3 transactions/)).toBeInTheDocument())
    expect(screen.getByText(/1 you categorised yourself \(kept\)/)).toBeInTheDocument()
    expect(screen.getByText('UPI/ZEPTO/1')).toBeInTheDocument()
    expect(mockApi.post).not.toHaveBeenCalledWith('/rules', expect.anything())
  })

  it('adds the rule, and applies it to existing matches only when asked', async () => {
    renderRules()
    await fillDraft()
    await waitFor(() => expect(screen.getByText(/Also categorise the 2 existing matches now/)).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/rules', expect.objectContaining({ pattern: 'zepto' })))
    expect(mockApi.post).not.toHaveBeenCalledWith('/rules/r1/apply')
    expect(await screen.findByText('"zepto"')).toBeInTheDocument()

    // The server gives the second rule an id of its own (a repeated id is a React key clash).
    mockApi.post.mockImplementation(path => (
      path === '/rules' ? Promise.resolve({ ...RULE, id: 'r2' })
        : path === '/rules/preview' ? Promise.resolve(PREVIEW)
          : Promise.resolve({ relabeled: 1, labeled: 1, protected: 1, unchanged: 0 })
    ))
    // The form closed on saving, so this opens it again.
    await waitFor(() => expect(screen.queryByLabelText(/When the transaction mentions/)).not.toBeInTheDocument())
    await fillDraft()
    await screen.findByRole('checkbox')
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/rules/r2/apply'))
  })

  it('pauses and removes a rule', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    mockApi.patch.mockResolvedValue({ ...RULE, enabled: false })
    mockApi.delete.mockResolvedValue(null)
    renderRules()
    fireEvent.click(await screen.findByRole('switch', { name: 'Use rule "zepto"' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/rules/r1', { enabled: false }))
    fireEvent.click(screen.getByLabelText('Remove rule "zepto"'))
    await waitFor(() => expect(screen.queryByText('"zepto"')).not.toBeInTheDocument())
  })

  it('names a rule\'s switch once, and says the state with the switch and a Paused pill, never by renaming it', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [{ ...RULE, enabled: false }]))
    renderRules()
    const toggle = await screen.findByRole('switch', { name: 'Use rule "zepto"' })
    expect(toggle).not.toBeChecked()
    expect(screen.getByText('Paused')).toBeInTheDocument()
    // The apply button names the rule too, since the list has one per row.
    expect(screen.getByRole('button', { name: 'Apply rule "zepto" to existing transactions' })).toBeDisabled()
  })

  it('keeps focus on the switch while a pause is in flight, and ignores a second press', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    let finish
    mockApi.patch.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ ...RULE, enabled: false }) }))
    const user = userEvent.setup()
    renderRules()
    const toggle = await screen.findByRole('switch', { name: 'Use rule "zepto"' })
    toggle.focus()
    await user.keyboard(' ')
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    // In flight: still enabled, still focused, and saying it is busy.
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    await user.keyboard(' ')
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(toggle).not.toBeChecked())
    expect(toggle).toHaveFocus()
    expect(toggle).not.toHaveAttribute('aria-busy')
  })

  it('keeps the apply and remove buttons focusable while they work', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : [RULE]))
    let finish
    mockApi.post.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ relabeled: 1, labeled: 0 }) }))
    const user = userEvent.setup()
    renderRules()
    const apply = await screen.findByRole('button', { name: 'Apply rule "zepto" to existing transactions' })
    apply.focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(apply).toBeEnabled()
    expect(apply).toHaveFocus()
    expect(apply).toHaveAttribute('aria-busy', 'true')
    await user.keyboard('{Enter}')
    expect(mockApi.post).toHaveBeenCalledTimes(1)
    finish()
    await waitFor(() => expect(apply).not.toHaveAttribute('aria-busy'))
  })

  it('moves focus to the next rule after removing one, and to the add button after removing the last', async () => {
    const two = [RULE, { ...RULE, id: 'r2', pattern: 'swiggy' }]
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : two))
    mockApi.delete.mockResolvedValue(null)
    const user = userEvent.setup()
    renderRules()
    const first = await screen.findByRole('button', { name: 'Remove rule "zepto"' })
    first.focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('switch', { name: 'Use rule "swiggy"' })).toHaveFocus()
    expect(screen.queryByRole('switch', { name: 'Use rule "zepto"' })).not.toBeInTheDocument()

    screen.getByRole('button', { name: 'Remove rule "swiggy"' }).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Use rule "swiggy"' })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: ADD })).toHaveFocus()
  })
})

describe('UserRules add form', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : []))
    mockApi.post.mockImplementation(path => Promise.resolve(path === '/rules/preview' ? PREVIEW : RULE))
  })

  it('is closed at first, and opens with focus in its first field', async () => {
    const user = userEvent.setup()
    renderRules()
    await screen.findByText('No rules yet.')
    expect(screen.queryByLabelText(/When the transaction mentions/)).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: ADD }))
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveFocus()
    expect(screen.getByText(/Your rules run first/)).toBeInTheDocument()
  })

  it.each([
    ['Escape', user => user.keyboard('{Escape}')],
    ['Close', user => user.click(screen.getByRole('button', { name: 'Close' }))],
  ])('closes with %s, returns focus to its button and keeps what was typed', async (_how, close) => {
    const user = userEvent.setup()
    renderRules()
    await user.click(screen.getByRole('button', { name: ADD }))
    await user.keyboard('gym')
    await close(user)
    expect(screen.queryByLabelText(/When the transaction mentions/)).not.toBeInTheDocument()
    const finish = screen.getByRole('button', { name: 'Finish your rule' })
    expect(finish).toHaveFocus()
    await user.click(finish)
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveValue('gym')
  })

  it('closes after saving, empty for the next one, with focus back on its button', async () => {
    const user = userEvent.setup()
    renderRules()
    await fillDraft()
    await user.click(screen.getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(screen.getByRole('button', { name: ADD })).toHaveFocus())
    openForm()
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveValue('')
  })

  it('stays open, with the draft, when saving fails', async () => {
    mockApi.post.mockImplementation(path => (path === '/rules/preview' ? Promise.resolve(PREVIEW) : Promise.reject(new Error('no'))))
    renderRules()
    await fillDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveValue('zepto')
  })

  it('says the rule was added, and closes, when only categorising the existing ones failed', async () => {
    mockApi.post.mockImplementation(path => (
      path === '/rules/preview' ? Promise.resolve(PREVIEW)
        : path === '/rules' ? Promise.resolve(RULE) : Promise.reject(new Error('no'))
    ))
    renderRules()
    await fillDraft()
    fireEvent.click(await screen.findByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }))
    await waitFor(() => expect(screen.getByRole('button', { name: ADD })).toBeInTheDocument())
    expect(toast.mock.calls.some(([words]) => /categorise the existing/.test(words))).toBe(true)
    expect(screen.getByText('"zepto"')).toBeInTheDocument()
  })
})

describe('UserRules while something else is going on', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? TREE : []))
  })

  it.each([
    ['did not load', () => Promise.reject(new Error('down'))],
    ['has not loaded', () => new Promise(() => {})],
  ])('reads the list again after saving when it %s', async (_how, first) => {
    let reads = 0
    mockApi.get.mockImplementation(path => {
      if (path === '/categories') return Promise.resolve(TREE)
      return ++reads === 1 ? first() : Promise.resolve([RULE])
    })
    mockApi.post.mockImplementation(path => Promise.resolve(path === '/rules/preview' ? PREVIEW : RULE))
    renderRules()
    await fillDraft()
    fireEvent.click(screen.getByRole('button', { name: 'Add rule' }))
    expect(await screen.findByText('"zepto"')).toBeInTheDocument()
    expect(reads).toBe(2)
  })

  it('stays open when Escape is pressed on a dropdown', async () => {
    renderRules()
    await screen.findByText('No rules yet.')
    openForm()
    await screen.findByRole('option', { name: 'Food & Dining' })
    fireEvent.keyDown(screen.getAllByRole('combobox')[0], { key: 'Escape' })
    expect(screen.getByRole('form', { name: 'New rule' })).toBeInTheDocument()
  })

  it('cannot be closed or typed in while saving', async () => {
    let finish
    mockApi.post.mockImplementation(path => (
      path === '/rules/preview' ? Promise.resolve(PREVIEW) : new Promise(resolve => { finish = () => resolve(RULE) })
    ))
    const user = userEvent.setup()
    renderRules()
    await fillDraft()
    await user.click(screen.getByRole('button', { name: 'Add rule' }))
    const field = screen.getByLabelText(/When the transaction mentions/)
    await user.type(field, ' shop{Escape}')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    await user.selectOptions(screen.getAllByRole('combobox')[0], '')
    expect(field).toHaveValue('zepto')
    expect(field).toHaveAttribute('readonly')
    expect(screen.getByLabelText('Payee name (optional)')).toHaveAttribute('readonly')
    expect(screen.getAllByRole('combobox')[0]).toHaveValue('Food & Dining')
    expect(screen.getByRole('button', { name: 'Close' })).toHaveAttribute('aria-disabled', 'true')
    finish()
    await waitFor(() => expect(screen.queryByRole('form', { name: 'New rule' })).not.toBeInTheDocument())
  })
})

describe('UserRules examples', () => {
  it('names no shop of one country', async () => {
    mockApi.get.mockResolvedValue([])
    renderRules()
    fireEvent.click(screen.getByRole('button', { name: ADD }))
    expect(screen.getByLabelText(/When the transaction mentions/)).toHaveAttribute('placeholder', 'e.g. gym, landlord, pharmacy')
    await screen.findByText('No rules yet.')
  })
})
