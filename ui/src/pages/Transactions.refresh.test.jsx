import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, act, within } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'

// The list reads itself again: there is no button for it (owner, 2027-01-02).
const { mockApi, jobs, files } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), put: vi.fn(), post: vi.fn(), patch: vi.fn() },
  jobs: { value: null, set: null },
  files: { value: [], set: null },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => vi.fn() }))
vi.mock('../contexts/AnnotationJobContext.jsx', async () => {
  const { useState } = await import('react')
  return { useAnnotationJob: () => { const [v, set] = useState(jobs.value); jobs.set = set; return v } }
})
vi.mock('../contexts/AddQueueContext.jsx', async () => {
  const { useState } = await import('react')
  return { useAddQueue: () => { const [v, set] = useState(files.value); files.set = set; return { entries: v } } }
})
vi.mock('../components/CategoryPicker.jsx', () => ({
  default: ({ category, onChange }) => (
    <select aria-label="Category" value={category} onChange={e => onChange({ category: e.target.value, subcategory: '' })}>
      <option value="">Select a category</option>
      <option value="Travel">Travel</option>
      <option value="Health">Health</option>
    </select>
  ),
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { announceDecided, announceUndone } from '../lib/undone.js'
import { WHILE_RUNNING_MS } from '../lib/useAutoRefresh.js'
import Transactions from './Transactions.jsx'

const day = n => `2026-11-${String(n).padStart(2, '0')}`
const txn = (n, more = {}) => ({
  id: `t${n}`, txn_date: day(n), amount: n * 10, debit_credit: 'debit', raw_description: `UPI/PAYEE ${n}`, counterparty_key: `P${n}`,
  payee: `Payee ${n}`, payee_all: `Payee ${n}`, note: null, channel: 'UPI', annotation_id: null, category: null, tags: [], ...more,
})
const sorted = (n, category, more = {}) => txn(n, { annotation_id: `a${n}`, category, subcategory: null, source: 'llm', confidence: 0.9, guess: false, ...more })

// The ledger as the server has it. Newest first; `after`, `limit` and `category` as the route does.
let ledger
let failing
let held // while set, list reads wait for it
const summary = rows => ({ count: rows.length, money_out: rows.reduce((t, r) => t + r.amount, 0), money_in: 0 })
function filtered(path) {
  const params = new URLSearchParams(path.split('?')[1])
  const category = params.get('category')
  let rows = [...ledger].sort((a, b) => (a.txn_date < b.txn_date ? 1 : a.txn_date > b.txn_date ? -1 : a.id < b.id ? 1 : -1))
  if (category) rows = rows.filter(t => (category === 'Uncategorized' ? !t.category : t.category === category))
  if (params.get('ids')) rows = rows.filter(t => params.get('ids').split(',').includes(t.id))
  if (params.get('guess')) rows = rows.filter(t => t.guess)
  if (params.get('q')) rows = rows.filter(t => t.payee.includes(params.get('q')))
  return { rows, params }
}
const gets = prefix => mockApi.get.mock.calls.map(c => c[0]).filter(p => p.startsWith(prefix))
const listReads = () => gets('/transactions?').filter(p => !p.includes('ids=')).length
const keptReads = () => gets('/transactions?').filter(p => p.includes('ids='))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  vi.clearAllMocks()
  localStorage.clear()
  jobs.value = { job: null, run: null, watchJobs: vi.fn() }
  files.value = []
  failing = false
  held = null
  ledger = [txn(1), txn(2), txn(3)]
  mockApi.get.mockImplementation(async path => {
    if (path === '/accounts') return [{ id: 'acc', account_label: 'Everyday' }]
    if (path === '/transactions/months') return { months: ['2026-11'] }
    if (path.startsWith('/transactions/summary')) { if (failing) throw new Error('down'); return summary(filtered(path).rows) }
    if (path.startsWith('/transactions/facets')) return { categories: ['Uncategorized', 'Travel'], sources: [] }
    if (path.startsWith('/transactions?')) {
      const { rows, params } = filtered(path)
      const from = params.get('after') ? rows.findIndex(r => r.id === params.get('after')) + 1 : 0
      const page = rows.slice(from, from + Number(params.get('limit')))
      if (held) await held
      if (failing) throw new Error('down')
      return page.map(r => ({ ...r }))
    }
    if (/^\/transactions\/t\d+$/.test(path)) {
      const row = ledger.find(t => path.endsWith(`/${t.id}`))
      if (!row) throw Object.assign(new Error('gone'), { status: 404 })
      return { ...row }
    }
    if (path === '/annotations/review-queue') return []
    if (path.startsWith('/groups')) return []
    if (path === '/categories') return [{ id: 'c1', name: 'Travel', parent_id: null }, { id: 'c2', name: 'Flights', parent_id: 'c1' }]
    return null
  })
})
afterEach(() => {
  vi.useRealTimers()
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
})

const pass = ms => act(() => vi.advanceTimersByTimeAsync(ms))
async function show(route = '/transactions') {
  render(
    <MemoryRouter initialEntries={[route]}>
      <PrivacyProvider><LedgerProvider><PeriodProvider><main><Transactions /></main></PeriodProvider></LedgerProvider></PrivacyProvider>
    </MemoryRouter>,
  )
  await pass(400)
}
const categorising = (done, total = 180) => act(() => jobs.set({ ...jobs.value, job: { id: 'j1', kind: 'annotate' }, run: { done, total } }))
const over = () => act(() => jobs.set(jobs.value))
const payees = () => Array.from(document.querySelectorAll('tbody th'), el => el.textContent.match(/Payee \d+/)[0])
const row = n => screen.getByText(`Payee ${n}`).closest('tr')
const visibility = value => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
  act(() => { document.dispatchEvent(new Event('visibilitychange')) })
}

describe('Transactions reads its list again by itself', () => {
  it('as categorising moves on, at most once in ten seconds, and at once when it ends', async () => {
    await show()
    expect(listReads()).toBe(1)
    await categorising(1)
    ledger[0] = sorted(1, 'Travel')
    for (let done = 2; done <= 30; done++) { await categorising(done); await pass(1000) }
    expect(listReads()).toBeGreaterThanOrEqual(3)
    expect(listReads()).toBeLessThanOrEqual(5)
    expect(row(1)).toHaveTextContent('Travel')
    const before = listReads()
    ledger[1] = sorted(2, 'Health')
    await over()
    await pass(10)
    expect(listReads()).toBe(before + 1)
    expect(row(2)).toHaveTextContent('Health')
    await pass(120_000)
    expect(listReads(), 'nothing more is read once it is over').toBe(before + 1)
  })

  it('when a statement lands, when changes are approved, and after an undo of what is not on the screen', async () => {
    await show()
    ledger.push(txn(4))
    act(() => files.set([{ id: 1, status: 'sorting', statement: { id: 's' } }]))
    await pass(2100)
    expect(payees()).toEqual(['Payee 4', 'Payee 3', 'Payee 2', 'Payee 1'])
    ledger.push(txn(5))
    act(() => announceDecided())
    await pass(10)
    expect(payees()[0]).toBe('Payee 5')
    ledger = ledger.filter(t => t.id !== 't5')
    act(() => announceUndone({ ids: ['c'], transactions: ['t5', 't9'] }))
    await pass(10)
    expect(payees()[0]).toBe('Payee 4')
  })

  it('on coming back to the window, once, and never while it is hidden', async () => {
    await show()
    ledger.push(txn(4))
    visibility('hidden')
    await categorising(50)
    await pass(60_000)
    expect(listReads()).toBe(1)
    visibility('visible')
    act(() => { window.dispatchEvent(new Event('focus')) })
    await pass(3000)
    expect(listReads()).toBe(2)
    expect(payees()[0]).toBe('Payee 4')
    // Categorising started in another window is followed from here.
    expect(jobs.value.watchJobs).toHaveBeenCalledTimes(1)
    // A focus without having left says nothing new.
    act(() => { window.dispatchEvent(new Event('focus')) })
    await pass(3000)
    expect(listReads()).toBe(2)
  })

  it('on first being looked at, when it was opened in a tab behind this one', async () => {
    visibility('hidden')
    await show()
    ledger.push(txn(4))
    visibility('visible')
    await pass(3000)
    expect(payees()[0]).toBe('Payee 4')
  })

  it('without a loading state, and without a new row element for what stayed', async () => {
    await show()
    const before = row(2)
    ledger.push(txn(4))
    let open
    held = new Promise(resolve => { open = resolve })
    act(() => announceDecided())
    await pass(10)
    expect(screen.queryByText('Loading…')).toBeNull()
    expect(payees()).toHaveLength(3)
    open()
    await pass(10)
    expect(payees()).toHaveLength(4)
    expect(row(2)).toBe(before)
  })

  it('keeps the old list when it cannot be read, says nothing, and tries again every fifteen seconds', async () => {
    await show()
    failing = true
    ledger.push(txn(4))
    act(() => announceDecided())
    await pass(10)
    expect(payees()).toHaveLength(3)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(listReads()).toBe(2)
    await pass(44_000)
    expect(listReads()).toBe(4)
    failing = false
    await pass(2000)
    expect(payees()).toHaveLength(4)
  })

  it('recovers by itself from a first read that failed', async () => {
    failing = true
    await show()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    failing = false
    act(() => announceDecided())
    await pass(10)
    expect(payees()).toHaveLength(3)
  })

  it('leaves the full pause after a slow read', async () => {
    await show()
    await pass(WHILE_RUNNING_MS)
    await categorising(1)
    let open
    held = new Promise(resolve => { open = resolve })
    await categorising(2)
    await pass(10)
    expect(listReads()).toBe(2)
    await pass(9000)
    open()
    held = null
    await pass(10)
    await categorising(3)
    await pass(9000)
    expect(listReads()).toBe(2)
    await pass(1100)
    expect(listReads()).toBe(3)
  })

  it('never reads twice at the same time', async () => {
    await show()
    let open
    held = new Promise(resolve => { open = resolve })
    act(() => announceDecided())
    await pass(10)
    for (let i = 0; i < 5; i++) { act(() => announceDecided()); await pass(10) }
    expect(listReads()).toBe(2)
    held = null
    open()
    await pass(10)
    expect(listReads()).toBe(3)
  })
})

describe('What a person is doing while the list is read again', () => {
  it('a half-typed search stays, and is what is read once it settles', async () => {
    await show()
    const search = screen.getByRole('searchbox')
    act(() => announceDecided())
    fireEvent.change(search, { target: { value: 'Payee 2' } })
    await pass(100)
    expect(search).toHaveValue('Payee 2')
    await pass(400)
    expect(payees()).toEqual(['Payee 2'])
    act(() => announceDecided())
    await pass(10)
    expect(search).toHaveValue('Payee 2')
    expect(payees()).toEqual(['Payee 2'])
  })

  it('an answer on its way never replaces the list of a filter chosen since', async () => {
    await show()
    let open
    held = new Promise(resolve => { open = resolve })
    act(() => announceDecided())
    await pass(10)
    held = null
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Payee 3' } })
    await pass(400)
    expect(payees()).toEqual(['Payee 3'])
    open()
    await pass(10)
    expect(payees()).toEqual(['Payee 3'])
  })

  it('ticked rows stay ticked and stay there, with what they are now, until they are let go', async () => {
    await show('/transactions?category=Uncategorized')
    fireEvent.click(within(row(2)).getByRole('checkbox'))
    ledger[1] = sorted(2, 'Travel')
    ledger[2] = sorted(3, 'Travel')
    act(() => announceDecided())
    await pass(10)
    expect(payees()).toEqual(['Payee 2', 'Payee 1'])
    expect(within(row(2)).getByRole('checkbox')).toBeChecked()
    expect(row(2)).toHaveTextContent('Travel')
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    // Letting go is enough: what stayed for it is read again.
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await pass(10)
    expect(payees()).toEqual(['Payee 1'])
  })

  it('many ticked rows are read again in one request, each with what it is now', async () => {
    ledger = Array.from({ length: 60 }, (_, i) => txn(i + 1, { txn_date: '2026-11-01' }))
    await show('/transactions?category=Uncategorized')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    ledger = ledger.map((t, i) => (i < 55 ? sorted(i + 1, 'Travel', { txn_date: '2026-11-01' }) : t))
    act(() => announceDecided())
    await pass(10)
    expect(keptReads()).toHaveLength(1)
    expect(gets('/transactions/t')).toEqual([])
    expect(screen.getByText('60 selected')).toBeInTheDocument()
    for (let n = 1; n <= 55; n++) expect(row(n)).toHaveTextContent('Travel')
  })

  it('a row under the pointer does not move because rows above it left, until the pointer is off the list', async () => {
    await show('/transactions?category=Uncategorized')
    fireEvent.pointerOver(row(2))
    ledger = [sorted(1, 'Travel'), txn(2), sorted(3, 'Travel')]
    act(() => announceDecided())
    await pass(10)
    // Payee 1 was under it, and goes.
    expect(payees()).toEqual(['Payee 3', 'Payee 2'])
    expect(row(3)).toHaveTextContent('Travel')
    fireEvent.pointerLeave(screen.getByRole('table').closest('[data-list]'))
    await pass(10)
    expect(payees()).toEqual(['Payee 2'])
  })

  it('a ticked transaction that was deleted is no longer there or counted', async () => {
    await show()
    fireEvent.click(within(row(2)).getByRole('checkbox'))
    fireEvent.click(within(row(1)).getByRole('checkbox'))
    ledger = ledger.filter(t => t.id !== 't2')
    act(() => announceDecided())
    await pass(10)
    expect(payees()).toEqual(['Payee 3', 'Payee 1'])
    expect(screen.getByText('1 selected')).toBeInTheDocument()
  })

  it('an open transaction that leaves the filter stays open with its draft, and its row gets the focus back', async () => {
    await show('/transactions?category=Uncategorized')
    fireEvent.click(row(2))
    await pass(10)
    const panel = screen.getByRole('dialog')
    fireEvent.change(within(panel).getByRole('combobox', { name: 'Category' }), { target: { value: 'Health' } })
    ledger[1] = sorted(2, 'Travel')
    await categorising(1)
    await categorising(2)
    await over()
    await pass(10)
    expect(screen.getByRole('dialog')).toBe(panel)
    expect(within(panel).getByRole('combobox', { name: 'Category' })).toHaveValue('Health')
    expect(payees()).toEqual(['Payee 3', 'Payee 2', 'Payee 1'])
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await pass(10)
    expect(row(2)).toHaveFocus()
  })

  it('an open transaction follows what it was given elsewhere, and its panel sends nothing old', async () => {
    ledger[1] = sorted(2, 'Health', { source: 'manual' })
    await show()
    fireEvent.click(row(2))
    await pass(10)
    const category = () => within(screen.getByRole('dialog')).getByRole('combobox', { name: 'Category' })
    expect(category()).toHaveValue('Health')
    ledger[1] = sorted(2, 'Travel', { source: 'manual' })
    act(() => announceDecided())
    await pass(10)
    expect(category()).toHaveValue('Travel')
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await pass(10)
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(row(2)).toHaveTextContent('Travel')
  })

  it('a guess answered elsewhere is not a guess in the open panel any more', async () => {
    ledger[1] = sorted(2, 'Health', { guess: true, confidence: 0.4 })
    await show()
    fireEvent.click(row(2))
    await pass(10)
    expect(screen.getByRole('button', { name: "Yes, that's right" })).toBeInTheDocument()
    ledger[1] = sorted(2, 'Travel', { source: 'manual' })
    act(() => announceDecided())
    await pass(10)
    expect(screen.queryByText(/Best guess/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Update' })).toBeInTheDocument()
  })

  it('tags saved on a guess leave it a guess', async () => {
    ledger[1] = sorted(2, 'Health', { guess: true, confidence: 0.4 })
    await show()
    fireEvent.click(row(2))
    await pass(10)
    fireEvent.click(screen.getByRole('button', { name: /^More/ }))
    fireEvent.change(screen.getByLabelText('Tags'), { target: { value: 'trip' } })
    mockApi.patch.mockImplementation(async (_, sent) => ({ id: 'a2', category: 'Health', subcategory: null, source: 'llm', confidence: 0.4, ...sent }))
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await pass(10)
    expect(mockApi.patch).toHaveBeenCalledWith('/annotations/a2', { tags: ['trip'] })
    fireEvent.click(row(2))
    await pass(10)
    expect(screen.getByText(/Best guess, not confirmed/)).toBeInTheDocument()
  })

  it('a read that began before an answer was saved does not put the old category back', async () => {
    await show()
    fireEvent.click(row(2))
    await pass(10)
    let open
    held = new Promise(resolve => { open = resolve })
    act(() => announceDecided())
    await pass(10)
    mockApi.post.mockImplementation(async () => {
      ledger[1] = sorted(2, 'Health', { source: 'manual' })
      return { id: 'a2', category: 'Health', subcategory: null, tags: [], source: 'manual', confidence: 1 }
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'Health' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await pass(10)
    expect(row(2)).toHaveTextContent('Health')
    held = null
    open()
    await pass(10)
    expect(row(2)).toHaveTextContent('Health')
    await pass(1500)
    expect(row(2)).toHaveTextContent('Health')
  })

  it('the figures above the list follow a category changed here', async () => {
    await show('/transactions?category=Uncategorized')
    expect(screen.getByText((_, el) => el.tagName === 'SPAN' && /^3 transactions · ₹60 out/.test(el.textContent))).toBeInTheDocument()
    fireEvent.click(row(2))
    await pass(10)
    mockApi.post.mockImplementation(async () => {
      ledger[1] = sorted(2, 'Health', { source: 'manual' })
      return { id: 'a2', category: 'Health', subcategory: null, tags: [], source: 'manual', confidence: 1 }
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'Health' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await pass(10)
    expect(screen.getByText((_, el) => el.tagName === 'SPAN' && /^2 transactions · ₹40 out/.test(el.textContent))).toBeInTheDocument()
    // The row itself does not go from under the person.
    expect(payees()).toHaveLength(3)
  })
})

describe('A long list read again', () => {
  // By text and not by role: asking hundreds of rows for their role takes seconds.
  const many = n => Array.from({ length: n }, (_, i) => txn(i + 1, { txn_date: `2026-${String(1 + Math.floor(i / 60)).padStart(2, '0')}-01`, id: `t${1000 + i}` }))

  it('reads down to where the person has come, so that new rows on top push none out below', async () => {
    ledger = many(620)
    await show('/transactions?month=all')
    fireEvent.click(screen.getByText('Load more'))
    await pass(10)
    const count = () => document.querySelectorAll('tbody tr').length
    expect(count()).toBe(620)
    ledger.push(txn(9001, { txn_date: '2026-12-01' }), txn(9002, { txn_date: '2026-12-01' }))
    act(() => announceDecided())
    await pass(10)
    expect(count()).toBe(622)
    expect(screen.getByText('Payee 1')).toBeInTheDocument()
    expect(screen.queryByText('Load more')).toBeNull()
  })

  it('a page asked for meanwhile is added once, after which the list is read again', async () => {
    ledger = many(620)
    await show('/transactions?month=all')
    let open
    held = new Promise(resolve => { open = resolve })
    act(() => announceDecided())
    await pass(10)
    fireEvent.click(screen.getByText('Load more'))
    await pass(10)
    held = null
    open()
    await pass(3000)
    const names = payees()
    expect(names).toHaveLength(620)
    expect(new Set(names).size).toBe(620)
  })
})
