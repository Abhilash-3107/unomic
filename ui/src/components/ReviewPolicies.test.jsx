import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../contexts/ToastContext.jsx'
import ReviewPolicies from './ReviewPolicies.jsx'

const POLICY = { id: 'p1', max_amount: 500, category: 'Transport', subcategory: null, enabled: true }
const POLICY_2 = { id: 'p2', max_amount: 200, category: 'Food & Dining', subcategory: null, enabled: true }

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  mockApi.get.mockImplementation(path => Promise.resolve(path === '/policies' ? [POLICY] : []))
  mockApi.patch.mockResolvedValue({ ...POLICY, max_amount: 700, resolved: 0 })
})

describe('policy limits and privacy mode', () => {
  // A limit is a rule setting, not a money figure: it stays readable with
  // amounts hidden, in the field and in the toast that confirms it.
  it('keeps the limit visible in the field and in its toast while amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)

    const limit = await screen.findByLabelText('Amount limit for Transport')
    expect(limit).toHaveValue(500)
    fireEvent.change(limit, { target: { value: '700' } })
    fireEvent.blur(limit)

    expect(await screen.findByText('Limit set to ₹700.')).toBeInTheDocument()
  })
})

describe('policy rows', () => {
  function renderPolicies(list = [POLICY, POLICY_2]) {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/policies' ? list : []))
    return render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
  }

  it('names every row control after its policy, so no two rows share a name', async () => {
    renderPolicies()
    expect(await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })).toBeInTheDocument()
    expect(screen.getByRole('switch', { name: 'Use the rule for small payments to people: Food & Dining' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove the rule for small payments to people: Transport' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove the rule for small payments to people: Food & Dining' })).toBeInTheDocument()
    expect(screen.getByLabelText('Amount limit for Transport')).toHaveValue(500)
    expect(screen.getByLabelText('Amount limit for Food & Dining')).toHaveValue(200)
  })

  it('keeps focus on the switch while a pause is in flight, and moves it on after a removal', async () => {
    let finish
    mockApi.patch.mockImplementation(() => new Promise(resolve => { finish = () => resolve({ ...POLICY, enabled: false }) }))
    mockApi.delete.mockResolvedValue({ returned_to_review: 0 })
    const user = userEvent.setup()
    renderPolicies()
    const toggle = await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })
    toggle.focus()
    await user.keyboard(' ')
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledTimes(1))
    expect(toggle).toBeEnabled()
    expect(toggle).toHaveFocus()
    expect(toggle).toHaveAttribute('aria-busy', 'true')
    finish()
    await waitFor(() => expect(toggle).not.toBeChecked())

    screen.getByRole('button', { name: 'Remove the rule for small payments to people: Transport' }).focus()
    await user.keyboard('{Enter}')
    expect(await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Food & Dining' })).toHaveFocus()
  })
})

describe('policy wording', () => {
  it('names no country\'s payment system', async () => {
    const { container } = render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
    await screen.findByRole('switch', { name: 'Use the rule for small payments to people: Transport' })
    expect(container).toHaveTextContent('Choose a category for small payments to people')
    expect(container).not.toHaveTextContent(/UPI|autos/)
  })
})

describe('policy add form', () => {
  const ADD = 'Add small payment rule'
  const TREE = [{ id: 'tr', name: 'Transport', parent_id: null }]
  const show = (list = []) => {
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/policies' ? list : TREE))
    return render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
  }
  const limit = () => screen.queryByLabelText(/Payments to people up to/)

  it('is closed at first, with nothing boxed around an empty list', async () => {
    show()
    await waitFor(() => expect(screen.queryByText('Loading your rules for small payments')).not.toBeInTheDocument())
    expect(limit()).not.toBeInTheDocument()
    expect(screen.queryByText('No rule for small payments yet')).not.toBeInTheDocument()
  })

  it('opens on the limit, keeps the draft on Escape and returns focus to its button', async () => {
    const user = userEvent.setup()
    show()
    await user.click(screen.getByRole('button', { name: ADD }))
    expect(limit()).toHaveFocus()
    expect(screen.getByText(/Businesses, people you've added/)).toBeInTheDocument()
    await user.clear(limit())
    await user.type(limit(), '250')
    await user.keyboard('{Escape}')
    expect(limit()).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Finish your rule for small payments' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Finish your rule for small payments' }))
    expect(limit()).toHaveValue(250)
  })

  it('closes after saving, with focus back on its button', async () => {
    mockApi.post.mockResolvedValue({ ...POLICY, resolved: 0 })
    const user = userEvent.setup()
    show()
    await user.click(screen.getByRole('button', { name: ADD }))
    await screen.findByRole('option', { name: 'Transport' })
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'Transport')
    await user.click(screen.getByRole('button', { name: ADD }))
    await waitFor(() => expect(screen.getByRole('button', { name: ADD })).toHaveFocus())
    expect(screen.queryByRole('form', { name: 'New rule for small payments' })).not.toBeInTheDocument()
  })

  it('moves focus to the add button after removing the last', async () => {
    mockApi.delete.mockResolvedValue({ returned_to_review: 0 })
    const user = userEvent.setup()
    show([POLICY])
    ;(await screen.findByRole('button', { name: 'Remove the rule for small payments to people: Transport' })).focus()
    await user.keyboard('{Enter}')
    await waitFor(() => expect(screen.getByRole('button', { name: ADD })).toHaveFocus())
  })

  it.each([
    ['did not load', () => Promise.reject(new Error('down'))],
    ['has not loaded', () => new Promise(() => {})],
  ])('reads the list again after saving when it %s', async (_how, first) => {
    let reads = 0
    mockApi.get.mockImplementation(path => {
      if (path !== '/policies') return Promise.resolve(TREE)
      return ++reads === 1 ? first() : Promise.resolve([POLICY])
    })
    mockApi.post.mockResolvedValue({ ...POLICY, resolved: 0 })
    const user = userEvent.setup()
    render(<PrivacyProvider><ToastProvider><ReviewPolicies /></ToastProvider></PrivacyProvider>)
    await user.click(screen.getByRole('button', { name: ADD }))
    await screen.findByRole('option', { name: 'Transport' })
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'Transport')
    await user.click(screen.getByRole('button', { name: ADD }))
    expect(await screen.findByLabelText('Amount limit for Transport')).toBeInTheDocument()
    expect(reads).toBe(2)
  })

  it('cannot be closed or typed in while saving', async () => {
    mockApi.post.mockImplementation(() => new Promise(() => {}))
    const user = userEvent.setup()
    show()
    await user.click(screen.getByRole('button', { name: ADD }))
    await screen.findByRole('option', { name: 'Transport' })
    await user.selectOptions(screen.getAllByRole('combobox')[0], 'Transport')
    await user.click(screen.getByRole('button', { name: ADD }))
    await user.type(limit(), '9{Escape}')
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(limit()).toHaveValue(500)
    expect(limit()).toHaveAttribute('readonly')
  })
})
