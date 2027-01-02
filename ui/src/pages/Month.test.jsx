import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, within, waitFor, cleanup, act } from '@testing-library/react'
import { Link, Routes, Route, useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

// The clock the person reads is India's: a stored UTC time is shown in it, not as it was written.
const { mockApi, toast } = vi.hoisted(() => {
  process.env.TZ = 'Asia/Kolkata'
  return {
    mockApi: { get: vi.fn(), post: vi.fn(), delete: vi.fn() },
    toast: vi.fn(),
  }
})
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class ApiError extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))
vi.mock('react-chartjs-2', () => ({ Chart: () => <div data-testid="chart" /> }))

const { jobCtx } = vi.hoisted(() => ({ jobCtx: { job: null, run: null } }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => jobCtx }))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { LedgerProvider } from '../contexts/LedgerContext.jsx'
import { PeriodProvider } from '../contexts/PeriodContext.jsx'
import { MonthStatesProvider } from '../contexts/MonthStatesContext.jsx'
import Month from './Month.jsx'
import { announceUndone } from '../lib/undone.js'
import MonthSummary from './MonthSummary.jsx'

const VERDICT = {
  money_in: 100000, money_out: 40000, invested: 10000, kept: 50000, kept_rate: 0.5, earned: 100000, unsorted_in: 0, other_in: 0,
  prev: { money_in: 90000, money_out: 50000, invested: 10000, kept: 30000, kept_rate: 0.33 },
}
const FIGURES = {
  period: { month: '2026-10', start: '2026-10-01', end: '2026-10-31', covered_through: '2026-10-31', partial: false, counted: 1, short: [] },
  comparison: { month: '2026-09', start: '2026-09-01', end: '2026-09-30', uniform: true },
  verdict: VERDICT,
    categories: [
    { category: 'Food & Dining', gross: 15000, net: 15000, offsets: 0, count: 5, subcategories: [] },
    { category: 'Uncategorized', gross: 5000, net: 5000, offsets: 0, count: 2, subcategories: [] },
  ],
  breakdown: { total: 40000, extras: [{ key: 'transfers', label: 'Transfers and cash', total: 20000, count: 2 }] },
  recurring: [
    { name: 'Rent', keys: ['RENT'], category: 'Housing', amount: 20000, cadence: 'monthly', active: true, last_date: '2026-10-03', paid_on: '2026-10-03', usual_day: 3, months_seen: 3, months_span: 3 },
    { name: 'Netflix', keys: ['NFLX'], category: 'Subscriptions', amount: 649, cadence: 'monthly', active: true, last_date: '2026-09-25', paid_on: null, usual_day: 25, months_seen: 3, months_span: 3 },
  ],
  recurring_summary: { monthly_total: 20649, count: 2 },
}
const INSIGHTS = {
  month: '2026-10', prev_month: '2026-09', months: ['2026-09', '2026-10'], comparison_note: [], unexplained: { count: 2, total: 5000 },
  ...FIGURES,
  pace: { days: 31, through: 31, current: Array.from({ length: 31 }, (_, i) => (i + 1) * 40000 / 31), previous: Array.from({ length: 30 }, (_, i) => (i + 1) * 1000) },
  kept_trend: [{ month: '2026-09', kept: 30000, money_in: 90000, partial: false }, { month: '2026-10', kept: 50000, money_in: 100000, partial: false }],
}
const CHECKLIST_OPEN = {
  statements: { done: true, accounts: [{ account_id: 'a1', name: 'Kotak savings', state: 'in', from: '2026-10-01', through: '2026-10-31', balanced: true }] },
  uncategorised: { done: false, count: 2, amount: 5000 },
  to_confirm: { done: false, count: 1 },
  month_over: { done: true, days_left: 0 },
}
const CHECKLIST_READY = { ...CHECKLIST_OPEN, uncategorised: { done: true, count: 0, amount: 0 }, to_confirm: { done: true, count: 0 } }
const state = (kind, extra = {}) => ({
  month: '2026-10', state: kind, checklist: kind === 'ready' || kind === 'closed' ? CHECKLIST_READY : CHECKLIST_OPEN,
  closed_at: kind === 'closed' ? '2026-12-03 20:00:00' : null, events: [], ...extra,
})
const CLOSED = state('closed', {
  summary: { version: 1, month: '2026-10', figures: { ...FIGURES, verdict: { ...VERDICT, money_in: 99999, kept: 49999 } }, checklist: CHECKLIST_READY, learned: { count: 6, names: ['Swiggy', 'Rent'] } },
  events: [{ month: '2026-10', event: 'close', at: '2026-12-03 20:00:00' }],
})

let txnCount
let monthState
let insights
let reviewCounts
let changes
function route(path) {
  if (path === '/annotations/review-queue/counts') return Promise.resolve(reviewCounts)
  if (path === '/statements') return Promise.resolve([{ id: 's1', account_label: 'Kotak savings', statement_month: '2026-10' }])
  if (path === '/accounts') return Promise.resolve([])
  if (path.startsWith('/transactions/summary')) return Promise.resolve({ count: txnCount })
  if (path.startsWith('/transactions?')) return Promise.resolve([])
  if (path === '/transactions/months') return Promise.resolve({ months: ['2026-09', '2026-10'] })
  if (path === '/months') return Promise.resolve({ current: '2026-12', months: [{ month: '2026-09', state: 'closed' }, { month: '2026-10', state: monthState.state }] })
  if (path.endsWith('/changes')) {
    if (typeof changes === 'function') return changes()
    return changes instanceof Error ? Promise.reject(changes) : Promise.resolve(changes)
  }
  if (path.startsWith('/months/')) return monthState instanceof Error ? Promise.reject(monthState) : Promise.resolve(monthState)
  // A new object each time, as a real read is.
  if (path.startsWith('/insights')) return insights instanceof Error ? Promise.reject(insights) : Promise.resolve({ ...insights })
  return Promise.resolve({})
}

const renderMonth = (entry = '/month/2026-10') => render(tree(entry))
function tree(entry) {
  return (
    <PrivacyProvider>
      <LedgerProvider>
        <PeriodProvider>
          <MonthStatesProvider>
            <MemoryRouter initialEntries={[entry]}>
              <Routes>
                <Route path="/add" element={<p>Adding screen</p>} />
                <Route path="/check" element={<p>Check screen</p>} />
                <Route path="/month" element={<Month />} />
                <Route path="/month/:month" element={<Month />} />
                <Route path="/month/:month/summary" element={<MonthSummary />} />
              </Routes>
            </MemoryRouter>
          </MonthStatesProvider>
        </PeriodProvider>
      </LedgerProvider>
    </PrivacyProvider>
  )
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
  insights = INSIGHTS
  reviewCounts = null
  changes = { available: true, since: null, commitments: [], paid_twice: [], fees: { total: 0, items: [] } }
  monthState = state('open')
  txnCount = 16
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-10T12:00:00') })
  mockApi.get.mockImplementation(route)
})

const guesses = n => ({ ...INSIGHTS, guesses: { count: n, set_aside: 0, money_out: n ? 3000 : 0 }, categories: [{ ...FIGURES.categories[0], guess: n ? 3000 : 0 }, FIGURES.categories[1]] })
const open = (extra = {}) => state('open', { checklist: { ...CHECKLIST_OPEN, ...extra } })
const DONE = { done: true, count: 0, amount: 0 }

describe('This month', () => {
  it('is titled by its month, and says what is open in one note with one filled button', async () => {
    insights = guesses(6)
    renderMonth()
    expect(await screen.findByRole('heading', { level: 1, name: 'October' })).toBeInTheDocument()
    expect(await screen.findByText('6 are our best guess, 2 have no category')).toBeInTheDocument()
    expect(screen.getByText('16 transactions')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: '2 have no category' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Check them' })).toHaveAttribute('href', '/check?month=2026-10')
    expect(screen.getByRole('link', { name: 'Check them' }).className).toContain('bg-accent')
    expect(screen.getByRole('link', { name: 'Add statement' })).toHaveAttribute('href', '/add')
    fireEvent.click(screen.getByRole('button', { name: 'October' }))
    expect(within(screen.getByRole('dialog', { name: 'Choose a month' })).getByRole('button', { name: 'September 2026, closed' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Go to September 2026' })).toBeEnabled()
  })

  it('asks to categorise when there is no guess to check, with no model too', async () => {
    renderMonth()
    expect(await screen.findByText('2 transactions have no category')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Categorise them' }).className).toContain('bg-accent')
  })

  it('says how many Check has in all when that is another number', async () => {
    insights = guesses(6)
    reviewCounts = { unsorted: 3, guesses: 6 }
    renderMonth()
    expect(await screen.findByText('9 to check in all months.')).toBeInTheDocument()
  })

  it('says how far the statements reach while they stop short of the month\'s end', async () => {
    insights = { ...INSIGHTS, period: { ...INSIGHTS.period, covered_through: '2026-10-08' } }
    renderMonth()
    expect(await screen.findByText(/16 transactions/)).toHaveTextContent('up to 8 October')
  })

  it('says all categorised, and one of a thing in the singular', async () => {
    txnCount = 1
    monthState = open({ uncategorised: DONE })
    renderMonth()
    expect(await screen.findByText('1 transaction, all categorised')).toBeInTheDocument()
  })

  it('shows Spent with rows that add up to it, each a way to its transactions of the month', async () => {
    renderMonth()
    const spent = await screen.findByRole('region', { name: 'Spent' })
    expect(within(spent).getByText('₹40,000')).toBeInTheDocument()
    expect(within(spent).getByRole('link', { name: /Food & Dining/ })).toHaveAttribute('href', '/transactions?category=Food+%26+Dining&month=2026-10')
    expect(within(spent).getByRole('link', { name: /Transfers and cash/ })).toHaveAttribute('href', '/transactions?category=Transfers&month=2026-10')
    expect(within(spent).getByRole('link', { name: /No category/ })).toHaveAttribute('href', '/transactions?category=Uncategorized&month=2026-10')
    expect(within(spent).getByText('₹15,000')).toBeInTheDocument()
    expect(within(spent).queryByText(/best guess/)).toBeNull()
  })

  it('names the guessed part of the bars in words', async () => {
    insights = guesses(38)
    renderMonth()
    const spent = await screen.findByRole('region', { name: 'Spent' })
    expect(spent).toHaveTextContent('The faded part, ₹3,000, is our best guess.')
  })

  it('shows Came in, Spent, Saved and Left, and the way to all transactions', async () => {
    renderMonth()
    const figures = await screen.findByRole('region', { name: 'In and out' })
    for (const [label, value] of [['Came in', '₹1,00,000'], ['Spent', '₹40,000'], ['Saved', '₹10,000'], ['Left', '₹50,000']]) {
      expect(within(figures).getByText(label).parentElement).toHaveTextContent(value)
    }
    expect(within(figures).getByRole('link', { name: 'See all transactions' })).toHaveAttribute('href', '/transactions?month=2026-10')
    // It reads no transactions of its own.
    expect(within(figures).queryByText('Latest')).toBeNull()
    expect(mockApi.get.mock.calls.filter(([path]) => path.startsWith('/transactions?'))).toEqual([])
  })

  it('invites checking the guesses, with one filled button', async () => {
    insights = guesses(38)
    monthState = open({ month_over: { done: false, days_left: 3 } })
    renderMonth()
    expect(await screen.findByText('38 transactions are our best guess')).toBeInTheDocument()
    const check = screen.getByRole('link', { name: 'Check them' })
    expect(check).toHaveAttribute('href', '/check?month=2026-10')
    expect(check.className).toContain('bg-accent')
  })

  it('says it of one transaction', async () => {
    insights = guesses(1)
    renderMonth()
    expect(await screen.findByText('1 is our best guess, 2 have no category')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check them' })).toBeInTheDocument()
  })

  it('asks for the next statement first once a later month is over without one', async () => {
    vi.setSystemTime(new Date('2026-12-02T12:00:00'))
    insights = guesses(3)
    renderMonth()
    expect(await screen.findByText('November is over')).toBeInTheDocument()
    const add = screen.getByRole('link', { name: 'Add statement' })
    expect(add).toHaveAttribute('href', '/add')
    expect(add.className).toContain('bg-accent')
    expect(screen.getByText('Still open from October.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check them' }).className).not.toContain('bg-accent')
  })

  it('offers the next statement when the latest month is closed', async () => {
    vi.setSystemTime(new Date('2026-12-02T12:00:00'))
    monthState = CLOSED
    renderMonth()
    expect(await screen.findByText('November is over')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add statement' }).className).toContain('bg-accent')
  })

  it('does not ask for a month that is still running', async () => {
    vi.setSystemTime(new Date('2026-11-30T12:00:00'))
    renderMonth()
    await screen.findByRole('region', { name: 'Spent' })
    expect(screen.queryByText('November is over')).toBeNull()
  })

  it('sends an empty ledger to the adding screen', async () => {
    insights = { months: [], month: null }
    renderMonth('/month')
    expect(await screen.findByText('Adding screen')).toBeInTheDocument()
  })

  it('shows an error with Retry when the figures cannot be read, never an empty month', async () => {
    insights = new Error('down')
    renderMonth()
    expect(await screen.findByRole('alert')).toHaveTextContent(/your month/)
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByText('Adding screen')).toBeNull()
  })

  it('keeps the figures when the month state cannot be read', async () => {
    monthState = new Error('down')
    renderMonth()
    expect(await screen.findByRole('region', { name: 'Spent' })).toBeInTheDocument()
    expect(await screen.findByText(/whether this month can be closed/)).toBeInTheDocument()
  })
})

describe('This month while categorising runs', () => {
  const working = done => {
    jobCtx.job = { id: 'j1', kind: 'annotate', status: 'running' }
    jobCtx.run = { done, total: 180, left: 6, slow: false, behind: null, shown: true }
  }
  afterEach(() => Object.assign(jobCtx, { job: null, run: null }))

  it('says that its figures are not final, and asks for nothing else until it is done', async () => {
    working(42)
    renderMonth()
    expect(await screen.findByText('Categorising 42 of 180, about 6 minutes left')).toBeInTheDocument()
    expect(screen.getByText('These figures are not final yet.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Spent', { selector: 'h2' })).toBeInTheDocument())
    expect(screen.queryByRole('link', { name: /^(Check|Categorise) (it|them)$/ })).not.toBeInTheDocument()
    expect(screen.queryByText(/is over/)).not.toBeInTheDocument()
    expect(screen.queryByText(/can close once/)).not.toBeInTheDocument()
  })

  it('reads its figures again a tenth at a time, not at every transaction', async () => {
    working(42)
    const { rerender } = renderMonth()
    await screen.findByText(/Categorising 42 of 180/)
    const reads = () => mockApi.get.mock.calls.filter(([path]) => path.startsWith('/insights')).length
    await act(async () => {})
    const before = reads()
    working(44)
    rerender(tree('/month/2026-10'))
    await act(async () => {})
    expect(reads()).toBe(before)
    working(55)
    rerender(tree('/month/2026-10'))
    await act(async () => {})
    expect(reads()).toBeGreaterThan(before)
  })

  it('leaves a month that is settled alone', async () => {
    working(42)
    monthState = state('ready')
    renderMonth()
    await screen.findByText(/all categorised/)
    expect(screen.queryByText(/not final/)).not.toBeInTheDocument()
  })
})

describe('Closing a month', () => {
  const ready = (to_confirm = { done: true, count: 0 }) => state('ready', { checklist: { ...CHECKLIST_READY, to_confirm } })

  it('is one quiet line, and the dialog says the open guesses stay as they are', async () => {
    monthState = ready({ done: false, count: 3 })
    mockApi.post.mockResolvedValue(CLOSED)
    renderMonth()
    const close = await screen.findByRole('button', { name: 'Close October' })
    expect(close.className).not.toContain('bg-accent')
    fireEvent.click(close)
    const dialog = screen.getByRole('dialog', { name: 'Close October?' })
    expect(dialog).toHaveTextContent('3 transactions are still our best guess. They stay as they are.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close October' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/months/2026-10/close'))
    expect(await screen.findByText(/^Closed /)).toBeInTheDocument()
  })

  it('says nothing of guesses when there are none', async () => {
    monthState = ready()
    renderMonth()
    fireEvent.click(await screen.findByRole('button', { name: 'Close October' }))
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/best guess/)
  })

  it('says what blocks it, with the way to deal with it in the note', async () => {
    renderMonth()
    expect(await screen.findByText('October can close once 2 transactions have a category.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Categorise them' })).toHaveAttribute('href', '/check?month=2026-10')
    expect(screen.queryByRole('button', { name: 'Close October' })).toBeNull()
  })

  it('opens Check on a transfer question asked in another month, which never goes round between two', async () => {
    monthState = open({ uncategorised: { done: false, count: 1, amount: 10, other_months: ['2026-09'] } })
    renderMonth()
    expect(await screen.findByRole('link', { name: 'Categorise it' })).toHaveAttribute('href', '/check?pair=2026-09')
  })

  it.each([
    [2, 1, '1 transaction has no category, and 1 in November', 'October can close once 1 transaction has a category, and 1 in November.'],
    [4, 1, '3 transactions have no category, and 1 in November', 'October can close once 3 transactions have a category, and 1 in November.'],
    [1, 1, '1 transaction in November has no category', 'October can close once 1 transaction in November has a category.'],
  ])('says only what is in this month, and the other month apart (%i asked, %i elsewhere)', async (all, elsewhere, title, blocker) => {
    monthState = open({ uncategorised: { done: false, count: all, amount: 10, other_months: ['2026-11'], elsewhere } })
    insights = guesses(0)
    renderMonth()
    expect(await screen.findByText(title)).toBeInTheDocument()
    expect(screen.getByText(blocker)).toBeInTheDocument()
  })

  it('names the statement that does not add up', async () => {
    monthState = open({
      statements: { done: false, accounts: [{ account_id: 'a1', name: 'Kotak savings', state: 'in', balanced: false }] },
      uncategorised: DONE,
    })
    renderMonth()
    expect(await screen.findByText('October cannot close: a Kotak savings statement does not add up.')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open Statements' })).toHaveAttribute('href', '/statements')
  })

  it('says nothing about closing while the month is running', async () => {
    monthState = open({ month_over: { done: false, days_left: 9 } })
    renderMonth()
    await screen.findByRole('region', { name: 'Spent' })
    expect(screen.queryByText(/October can/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Close October' })).toBeNull()
  })

  it('says why when the server refuses the close', async () => {
    monthState = ready()
    mockApi.post.mockRejectedValue(Object.assign(new Error('October is not ready to close yet.'), { status: 409 }))
    renderMonth()
    fireEvent.click(await screen.findByRole('button', { name: 'Close October' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close October' }))
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/close October/), 'error', { duration: 0 }))
  })

  it('a closed month is marked, reads its saved figures, and keeps Summary and Reopen', async () => {
    monthState = CLOSED
    mockApi.post.mockResolvedValue(state('open'))
    renderMonth()
    expect(await screen.findByText('Closed 4 Dec')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Summary' })).toHaveAttribute('href', '/month/2026-10/summary')
    expect(screen.getByText(/6 payees will be categorised on their own/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for October' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Reopen October' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reopen October' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/months/2026-10/reopen'))
  })
})

describe('What This month says after an action', () => {
  const after = stateOf => renderMonth({ pathname: '/month/2026-10', state: stateOf })

  it('after the last answer, with Undo last that goes back to Check', async () => {
    insights = guesses(0)
    mockApi.post.mockResolvedValue({ restored: 3 })
    after({ checked: { count: 16, tokens: ['a', 'b'] } })
    expect(await screen.findByText('All 16 transactions checked')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo last' }))
    expect(await screen.findByText('Check screen')).toBeInTheDocument()
    expect(mockApi.post.mock.calls).toEqual([
      ['/changes/b/undo'],
      ['/changes/a/undo'],
    ])
  })

  it.each([[true, 1], [false, 0]])('promises the same answers next month only when a payee can be remembered (%s)', async (remembered, times) => {
    after({ checked: { count: 2, tokens: ['a'], newRules: 0, remembered } })
    expect(await screen.findByText('All 2 transactions checked')).toBeInTheDocument()
    expect(screen.queryAllByText('Your answers will be used for the same payees next month.')).toHaveLength(times)
  })

  it('says nothing of the check once the month is closed: what was learned is said for the whole month', async () => {
    monthState = CLOSED
    after({ checked: { count: 1, tokens: ['a'], newRules: 1 } })
    expect(await screen.findAllByText(/categorised on (its|their) own from now on|No new payee to remember/)).toHaveLength(1)
    expect(screen.queryByText('1 transaction checked')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Undo last' })).toBeNull()
  })

  it('puts the keyboard on what it says after the last answer', async () => {
    after({ checked: { count: 3, tokens: ['a'] } })
    await waitFor(() => expect(screen.getByRole('status')).toHaveFocus())
    expect(screen.getByRole('status')).toHaveTextContent('All 3 transactions checked')
  })

  it('takes the button away and says why when the undo is refused', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('Some transactions changed since.'), { status: 409 }))
    after({ checked: { count: 1, tokens: ['a'] } })
    expect(await screen.findByText('1 transaction checked')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Undo last' }))
    expect(await screen.findByText('Some transactions changed since.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Undo last' })).toBeNull()
    // The button is gone with the keyboard on it: it goes to what says why.
    expect(screen.getByRole('status')).toHaveFocus()
  })

  it('drops the note when what it counts was undone from elsewhere', async () => {
    after({ checked: { count: 1, tokens: ['a'] } })
    expect(await screen.findByText('1 transaction checked')).toBeInTheDocument()
    await act(async () => announceUndone({ ids: ['a'], transactions: [] }))
    expect(screen.queryByText('1 transaction checked')).toBeNull()
  })

  it('takes back what it can, goes to Check and names what stayed', async () => {
    mockApi.post.mockResolvedValue({ restored: 1, left: [{ transaction_id: 't', name: 'Swiggy', why: 'edited since' }] })
    after({ checked: { count: 2, tokens: ['a'] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Undo last' }))
    expect(await screen.findByText('Check screen')).toBeInTheDocument()
    expect(toast).toHaveBeenCalledWith('Undone. Left as it is, edited since: Swiggy.', 'info', { duration: 0 })
  })

  it('offers to remove the file just added, after asking', async () => {
    mockApi.delete.mockResolvedValue(null)
    jobCtx.watchJobs = vi.fn()
    after({ added: { batch: 'b', transactions: 3, transfers: 0, account: null, months: ['2026-10'], statements: [{ id: 's1', name: 'a.pdf' }], pending: 0, failed: [] } })
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }))
    const dialog = await screen.findByRole('dialog')
    // Like every delete, it opens on Cancel: a stray Enter removes nothing.
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus()
    fireEvent.keyDown(dialog, { key: 'Enter' })
    expect(mockApi.delete).not.toHaveBeenCalled()
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/statements/s1'))
    // It may have been waiting to be categorised.
    await waitFor(() => expect(jobCtx.watchJobs).toHaveBeenCalledTimes(1))
    delete jobCtx.watchJobs
  })

  it('names every month added and every file left out', async () => {
    after({ added: { transactions: 24, transfers: 0, account: null, months: ['2026-10', '2026-11'], failed: ['b.pdf was not added. Nothing new in it.'] } })
    expect(await screen.findByText('24 transactions added, across October and November')).toBeInTheDocument()
    expect(screen.getByText(/b\.pdf was not added/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Add another' })).toHaveAttribute('href', '/add')
  })

  it('after adding a statement, what was added', async () => {
    after({ added: { transactions: 128, transfers: 2, account: { id: 'a9', label: 'Kotak ··1234' } } })
    expect(await screen.findByText('128 transactions added')).toBeInTheDocument()
    expect(screen.getByText(/2 transfers paired with your other accounts/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Name the account' })).toHaveAttribute('href', '/statements')
  })

  it('says what the ledger already had, and when a balance could not be checked', async () => {
    after({ added: { transactions: 3, transfers: 0, account: null, already: 12, unchecked: true } })
    expect(await screen.findByText(/12 were already in your ledger\. No running balance in a file, so it could not be checked\./)).toBeInTheDocument()
  })
})

describe('The month summary', () => {
  it('shows a closed month as saved, with its history', async () => {
    monthState = { ...CLOSED, events: [{ month: '2026-10', event: 'close', at: '2026-11-20 09:00:00' }, { month: '2026-10', event: 'reopen', at: '2026-11-25 09:00:00' }, { month: '2026-10', event: 'close', at: '2026-12-03 20:00:00' }] }
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByRole('heading', { level: 1, name: 'October 2026 summary' })).toBeInTheDocument()
    expect(screen.getAllByText(/Closed 4 Dec 2026, 1:30 AM/).length).toBeGreaterThan(0)
    expect(document.querySelector('[data-double-rule]')).toHaveTextContent('₹49,999')
    expect(document.querySelector('[data-event-line]')).toHaveTextContent('Closed 20 Nov 2026, 2:30 PM · Reopened 25 Nov 2026, 2:30 PM · Closed 4 Dec 2026, 1:30 AM')
    expect(screen.getByText('6 payees will be categorised on their own from now on.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print or save as PDF' })).toBeInTheDocument()
  })

  it('shows how each line moved against the comparison, or that there is none', async () => {
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByText('change against September')).toBeInTheDocument()
    const landed = screen.getByText('In and out').closest('section')
    // Left 50,000 against 30,000; Came in 100,000 against 90,000; Spent 40,000 against 50,000.
    expect(landed).toHaveTextContent('up ₹20,000')
    expect(landed).toHaveTextContent('up ₹10,000')
    expect(landed).toHaveTextContent('down ₹10,000')
    cleanup()
    insights = { ...INSIGHTS, comparison: null, verdict: { ...VERDICT, prev: null } }
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByText('no comparison')).toBeInTheDocument()
    expect(screen.getByText('In and out').closest('section')).not.toHaveTextContent(/\b(up|down) ₹/)
  })

  it('puts the refunds note on its own line, outside the Came in figure and its move', async () => {
    insights = { ...INSIGHTS, verdict: { ...VERDICT, other_in: 2611 } }
    renderMonth('/month/2026-10/summary')
    const note = await screen.findByText(/in refunds and paybacks/)
    expect(note.closest('dd')).toBeNull()
  })

  it('says that the figures are not final while categorising runs', async () => {
    Object.assign(jobCtx, { run: { done: 42, total: 180, left: 6, slow: false, behind: null, shown: true } })
    try {
      const { rerender } = renderMonth('/month/2026-10/summary')
      expect(await screen.findByText('Not closed yet. Categorising is still running, so these figures are not final.')).toBeInTheDocument()
      expect(screen.queryByText(/live figures/)).not.toBeInTheDocument()
      // Once it is done they are read again.
      const reads = () => mockApi.get.mock.calls.filter(([path]) => path.startsWith('/insights')).length
      const before = reads()
      jobCtx.run = null
      rerender(tree('/month/2026-10/summary'))
      expect(await screen.findByText('Not closed yet. These are live figures.')).toBeInTheDocument()
      await waitFor(() => expect(reads()).toBeGreaterThan(before))
    } finally {
      jobCtx.run = null
    }
  })

  it('says Not closed yet over live figures for an open month', async () => {
    renderMonth('/month/2026-10/summary')
    expect(await screen.findByText('Not closed yet. These are live figures.')).toBeInTheDocument()
    expect(screen.queryByText('Payees remembered this month')).toBeNull()
  })

  it('hides every amount when amounts are hidden', async () => {
    localStorage.setItem('fc_privacy_hidden', '1')
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    await screen.findByText('In and out')
    const clone = document.body.cloneNode(true)
    clone.querySelectorAll('[data-privacy-mask]').forEach(n => n.remove())
    expect(clone.textContent).not.toMatch(/₹\d/)
    expect(document.querySelectorAll('[data-privacy-mask]').length).toBeGreaterThan(8)
  })
})

const FOUND = {
  available: true, since: { month: '2026-09', closed: true }, paid_twice: [], fees: { total: 0, items: [] },
  commitments: [{ type: 'price', name: 'Netflix', keys: ['NFLX'], before: 649, after: 799, date: '2026-10-05' }],
}

describe('what changed since the last close', () => {
  it('sits under the panels on This month, and is read again when the month closes', async () => {
    changes = FOUND
    monthState = state('ready')
    mockApi.post.mockResolvedValue(CLOSED)
    renderMonth()
    const block = await screen.findByRole('region', { name: 'Since September' })
    const figures = screen.getByRole('region', { name: 'In and out' })
    expect(figures.compareDocumentPosition(block) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const asked = () => mockApi.get.mock.calls.filter(([p]) => p === '/months/2026-10/changes').length
    expect(asked()).toBe(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close October' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Close October' }))
    await waitFor(() => expect(asked()).toBe(2))
  })

  it('is a part of the summary, with every line and no links', async () => {
    changes = FOUND
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    const part = await screen.findByRole('region', { name: 'Since September' })
    expect(part).toHaveTextContent('Netflix charged ₹799, was ₹649')
    expect(within(part).queryByRole('link')).toBeNull()
  })

  it('keeps the rest of the summary, the checklist too, and lets the part break between lines', async () => {
    changes = FOUND
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    const part = await screen.findByRole('region', { name: 'Since September' })
    expect(part.className).not.toContain('break-inside-avoid')
    expect(part.querySelector('li .break-inside-avoid')).not.toBeNull()
    const checklist = screen.getByRole('region', { name: 'The checklist as it closed' })
    expect(within(checklist).getAllByRole('listitem').length).toBeGreaterThan(3)
    expect(checklist.className).toContain('break-inside-avoid')
  })

  it('prints that the changes could not be loaded, without blocking the summary', async () => {
    changes = new Error('down')
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Couldn\'t load what changed.')
    expect(alert.className).not.toContain('print:hidden')
    expect(alert.className).toContain('print:[&_button]:hidden')
    expect(screen.getByRole('region', { name: 'History' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Print or save as PDF' })).toBeEnabled()
  })

  it('waits to offer printing until the changes have answered', async () => {
    let answer
    changes = () => new Promise(resolve => { answer = resolve })
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    await screen.findByRole('region', { name: 'History' })
    await waitFor(() => expect(answer).toBeTypeOf('function'))
    const print = screen.getByRole('button', { name: 'Print or save as PDF' })
    expect(print).toBeDisabled()
    answer(FOUND)
    await waitFor(() => expect(print).toBeEnabled())
  })

  it('is no part of the summary of a month closed before it was kept', async () => {
    changes = { ...FOUND, available: false, since: null, commitments: [] }
    monthState = CLOSED
    renderMonth('/month/2026-10/summary')
    await screen.findByRole('region', { name: 'History' })
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/months/2026-10/changes'))
    expect(screen.queryByRole('region', { name: /Since|Worth a look/ })).toBeNull()
  })
})

describe('the way back to This month', () => {
  function Other() {
    const navigate = useNavigate()
    return <><button onClick={() => navigate(-1)}>Back</button><Link to="/month/2026-10">October</Link></>
  }
  async function leaveAt(top) {
    render(
      <PrivacyProvider><LedgerProvider><MemoryRouter initialEntries={['/month/2026-10']}><PeriodProvider><MonthStatesProvider>
        <main>
          <Routes>
            <Route path="/month/:month" element={<Month />} />
            <Route path="/transactions" element={<Other />} />
          </Routes>
        </main>
      </MonthStatesProvider></PeriodProvider></MemoryRouter></LedgerProvider></PrivacyProvider>,
    )
    const row = await screen.findByRole('link', { name: /Food & Dining/ })
    await act(async () => {})
    const main = screen.getByRole('main')
    main.scrollTop = top
    fireEvent.click(row)
    main.scrollTop = 0 // as a shorter page leaves it
    return main
  }

  it('is at the place it was left at, once its figures are in', async () => {
    const main = await leaveAt(320)
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(main.scrollTop).toBe(0)
    await screen.findByRole('link', { name: /Food & Dining/ })
    await waitFor(() => expect(main.scrollTop).toBe(320))
  })

  // What is under the figures comes later: until then the page is too short to go all the way.
  it.each([
    ['gets there as the page grows', () => {}, 320],
    ['stops when the person scrolls meanwhile', main => fireEvent.wheel(main), 132],
  ])('%s', async (_, meanwhile, ends) => {
    let grow
    vi.stubGlobal('ResizeObserver', class { constructor(f) { grow = f } observe() {} disconnect() { grow = () => {} } })
    try {
      const main = await leaveAt(320)
      let top = 0
      let most = 132
      Object.defineProperty(main, 'scrollTop', { configurable: true, get: () => top, set: v => { top = Math.min(v, most) } })
      fireEvent.click(screen.getByRole('button', { name: 'Back' }))
      await waitFor(() => expect(main.scrollTop).toBe(132))
      meanwhile(main)
      most = 900
      act(() => grow())
      expect(main.scrollTop).toBe(ends)
      main.scrollTop = 40
      act(() => grow())
      expect(main.scrollTop).toBe(40)
    } finally { vi.unstubAllGlobals() }
  })

  it('a link to it opens it at the top', async () => {
    const main = await leaveAt(320)
    fireEvent.click(screen.getByRole('link', { name: 'October' }))
    await screen.findByRole('link', { name: /Food & Dining/ })
    await act(async () => {})
    expect(main.scrollTop).toBe(0)
  })
})
