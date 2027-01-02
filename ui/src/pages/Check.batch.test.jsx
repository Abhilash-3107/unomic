import { describe, it, expect, beforeEach, vi } from 'vitest'
import { cleanup, render, screen, fireEvent, within, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const { toast } = vi.hoisted(() => ({ toast: vi.fn() }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))
const { running } = vi.hoisted(() => ({ running: { job: null } }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => running }))
vi.mock('../contexts/PrivacyContext.jsx', () => ({ usePrivacy: () => ({ hidden: false }) }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ({ multiple: false }) }))

import { announceDecided } from '../lib/undone.js'
import ReviewQueue from './ReviewQueue.jsx'

let nextId = 0
const card = (payee, extra = {}) => {
  const id = `t${++nextId}`
  return {
    annotation_id: `a-${id}`, transaction_id: id, txn_date: '2026-10-03', amount: 100, debit_credit: 'debit',
    raw_description: `UPI/${payee}`, payee, category: 'Food', subcategory: null, tags: [], source: 'llm', confidence: 0.7,
    group_key: `${payee}|debit`, payee_kind: 'business',
    suggestions: [{ category: 'Food', subcategory: null, reason: 'Matches one of the built-in payee patterns.' }], ...extra,
  }
}
// Six waiting, four payees: two fairly sure groups of two and one, a weak guess, a person, a bare one.
const sixAndMore = () => [
  card('BAKERY'), card('BAKERY', { amount: 40 }),
  card('FERRY', { category: 'Transport', suggestions: [] }),
  card('KIOSK', { confidence: 0.3 }),
  card('MOREAU', { payee_kind: 'person' }),
  card('MYSTERY', { annotation_id: null, category: null, confidence: null, suggestions: [] }),
]

let queue
let served
beforeEach(() => {
  vi.clearAllMocks()
  nextId = 0
  running.job = null
  queue = sixAndMore()
  served = 0
  mockApi.get.mockImplementation(path => {
    const [where, month] = path.split('?month=')
    const listed = queue.filter(it => !month || it.txn_date.startsWith(month))
    if (where === '/annotations/review-queue') { served += 1; return Promise.resolve(listed) }
    if (where === '/annotations/review-queue/counts') {
      const months = {}
      for (const it of queue) months[it.txn_date.slice(0, 7)] = (months[it.txn_date.slice(0, 7)] ?? 0) + 1
      return Promise.resolve({ unsorted: 0, guesses: listed.length, set_aside: 0, months })
    }
    if (path === '/transactions?limit=1') return Promise.resolve([{ id: 't' }])
    if (path === '/categories') return Promise.resolve([
      { id: 1, name: 'Food', parent_id: null }, { id: 2, name: 'Transport', parent_id: null }, { id: 3, name: 'Fuel', parent_id: 2 },
    ])
    if (path === '/config') return Promise.resolve({ ai_active: false })
    return Promise.resolve([])
  })
  mockApi.post.mockResolvedValue({ updated: 0, reevaluated: [], reevaluation_failed: false, change_id: 'u1' })
})

async function renderCheck(at = '/check') {
  const page = <MemoryRouter initialEntries={[at]}><ReviewQueue key="check" /></MemoryRouter>
  const { rerender } = render(page)
  await screen.findByRole('heading', { level: 1, name: /to check/ })
  await act(async () => {})
  // A categorising run that starts and ends, and leaves only `left` waiting.
  return async left => {
    const again = () => act(async () => { rerender(<MemoryRouter initialEntries={[at]}><ReviewQueue key="check" /></MemoryRouter>) })
    running.job = { id: 'j' }
    await again()
    queue = left
    running.job = null
    await again()
  }
}
const row = name => screen.getByRole('listitem', { name })

describe('Check with more than five waiting', () => {
  it.each([['SHOP', true], [null, false]])('promises to remember only after answering a payee it can (key %s)', async (key, promised) => {
    queue = sixAndMore().map(item => ({ ...item, counterparty_key: key }))
    await renderCheck()
    const promise = () => screen.queryByText(/Payees you answer here are remembered/)
    expect(promise()).toBeNull()
    queue = queue.slice(2)
    await act(async () => { fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' })) })
    expect(Boolean(promise())).toBe(promised)
    expect(screen.getByText(/You can stop at any time\./)).toBeInTheDocument()
  })

  it('opens the transactions of a payee under its row, newest first, and answers nothing by it', async () => {
    queue = [
      card('BAKERY', { txn_date: '2026-10-03', note: 'cake' }), card('BAKERY', { txn_date: '2026-10-09', amount: 40 }),
      ...sixAndMore().slice(2),
    ]
    await renderCheck()
    const count = within(row('BAKERY')).getByRole('button', { name: '2 transactions' })
    expect(count).toHaveAttribute('aria-expanded', 'false')
    // The keyboard starts on the answer.
    expect(within(row('BAKERY')).getByRole('button', { name: 'Yes' })).toHaveFocus()
    expect(screen.queryByRole('list', { name: 'Transactions of BAKERY' })).toBeNull()
    fireEvent.click(count)
    const lines = within(screen.getByRole('list', { name: 'Transactions of BAKERY' })).getAllByRole('listitem')
    expect(lines.map(l => l.textContent)).toEqual(['Fri, 9 Oct₹40.00', 'Sat, 3 Octcake₹100.00'])
    expect(within(row('BAKERY')).getByRole('button', { name: 'Yes' })).toBeInTheDocument()
    fireEvent.click(count)
    expect(screen.queryByRole('list', { name: 'Transactions of BAKERY' })).toBeNull()
    // One transaction is all in its row.
    expect(within(row('FERRY')).getAllByRole('button').map(b => b.textContent)).toEqual(['Yes', 'Change'])
  })

  it('groups by payee, with the number, the total and the reason', async () => {
    await renderCheck()
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('6 transactions to check')
    expect(row('BAKERY')).toHaveTextContent('2 transactions, ₹140.00, 3 Oct')
    expect(within(row('BAKERY')).getByText('Matches one of the built-in payee patterns.')).toBeInTheDocument()
    expect(row('BAKERY')).toHaveTextContent('Food?')
    expect(screen.queryByRole('group', { name: /Payment to/ })).not.toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/month')
  })

  it('says each count once: in the title, on the button, and how far along', async () => {
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.startsWith('/transactions/summary') ? Promise.resolve({ count: 20 }) : get(path)))
    await renderCheck()
    const aside = screen.getByRole('complementary', { name: 'How far along' })
    await waitFor(() => expect(aside).toHaveTextContent(/^Checked or sure14 of 20In OctoberYou can stop at any time\.$/))
    expect(within(screen.getByRole('list', { name: 'Steps' })).getAllByRole('listitem').map(li => li.textContent))
      .toEqual(['Add statement (done)', 'Categorise (done)', 'Check'])
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('We are fairly sure about these')
    expect(screen.getByRole('button', { name: 'Confirm 3' })).toBeInTheDocument()
  })

  it('counts the months when there are several, and never lists them', async () => {
    queue = [...sixAndMore(), card('JULY', { txn_date: '2026-07-04' })]
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.startsWith('/transactions/summary') ? Promise.resolve({ count: 20 }) : get(path)))
    await renderCheck()
    await waitFor(() => expect(screen.getByRole('complementary', { name: 'How far along' })).toHaveTextContent(/^Checked or sure33 of 40In 2 months/))
  })

  it('has one heading over the list when nothing is fairly sure', async () => {
    queue = sixAndMore().map(item => ({ ...item, category: null, suggestions: [] }))
    await renderCheck()
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('These need a look')
    expect(screen.queryByRole('heading', { level: 3 })).not.toBeInTheDocument()
  })

  it('confirms every fairly sure one in one request, and leaves the rest', async () => {
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(mockApi.post).toHaveBeenCalledWith('/annotations/confirm-guesses', {
      items: ['t1', 't2', 't3'].map((id, i) => ({ transaction_id: id, category: i < 2 ? 'Food' : 'Transport', subcategory: null })),
    })
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(row('KIOSK')).toBeInTheDocument()
    expect(row('MOREAU')).toBeInTheDocument()
    expect(row('MYSTERY')).toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[0]).toBe('Confirmed 3 transactions')
  })

  it('lists every payment the button confirms, and only holds back the ones that need a look', async () => {
    queue = [
      ...Array.from({ length: 12 }, (_, i) => card(`SURE${i}`)),
      ...Array.from({ length: 10 }, (_, i) => card(`WEAK${i}`, { confidence: 0.3 })),
    ]
    await renderCheck()
    expect(screen.getByRole('button', { name: 'Confirm 12' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem', { name: /^SURE/ })).toHaveLength(12)
    expect(screen.getAllByRole('listitem', { name: /^WEAK/ })).toHaveLength(8)
    fireEvent.click(screen.getByRole('button', { name: 'Show 2 more' }))
    expect(screen.getAllByRole('listitem', { name: /^WEAK/ })).toHaveLength(10)
  })

  it('says the subcategory Yes would save', async () => {
    queue = [card('DINER', { subcategory: 'Restaurants' }), ...sixAndMore()]
    await renderCheck()
    expect(row('DINER')).toHaveTextContent('Food › Restaurants?')
  })

  it.each([
    ['another name', 'ETERNAL LIMITE', {}, true],
    ['the same name, longer', 'ZOMATO LTD', {}, false],
    ['a name the person chose', 'ETERNAL LIMITE', { payee_name: 'Zomato' }, false],
  ])("gives the bank's name for a payee: %s", async (_case, printed, extra, said) => {
    queue = [card('Zomato', { printed, ...extra }), ...sixAndMore()]
    await renderCheck()
    expect(Boolean(within(row('Zomato')).queryByText(`${printed} on your statement`))).toBe(said)
  })

  it('shows it is working while a large answer is saved', async () => {
    mockApi.post.mockReturnValue(new Promise(() => {}))
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    expect(await screen.findByRole('button', { name: /Confirming 3/ })).toHaveAttribute('aria-busy', 'true')
  })

  it('says how many other transactions were decided again, and that one Undo takes it all back', async () => {
    mockApi.post.mockResolvedValue({
      updated: 2, reevaluated: [{ transaction_id: 't4', resolved: true }], reevaluation_failed: false, change_id: 'u1',
    })
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    expect(toast.mock.calls.at(-1)[0]).toBe('Confirmed 2 transactions. 1 other transaction was decided again.')
    mockApi.post.mockResolvedValue({})
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/u1/undo')
  })

  it('says in the server\'s words why it will not undo', async () => {
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    const refusal = 'What this changed has been edited since, so there is nothing to undo.'
    mockApi.post.mockRejectedValue(Object.assign(new Error(refusal), { status: 409 }))
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    await waitFor(() => expect(toast.mock.calls.at(-1)).toEqual([refusal, 'error', { duration: 0 }]))
  })

  it('names what stayed when only some of an answer went back', async () => {
    await renderCheck()
    fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' }))
    await waitFor(() => expect(toast).toHaveBeenCalled())
    mockApi.post.mockResolvedValue({ restored: 1, left: [{ transaction_id: 't1', name: 'BAKERY', why: 'edited since' }] })
    await act(async () => { toast.mock.calls.at(-1)[2].action.onClick() })
    await waitFor(() => expect(toast.mock.calls.at(-1)).toEqual(
      ['Undone. Left as it is, edited since: BAKERY.', 'info', { duration: 0 }]))
  })

  it('reads the list again when a guess changed before it was confirmed', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('Some of these guesses have changed since they were shown. Nothing was confirmed.'), { status: 409 }))
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(served).toBe(2))
    expect(toast.mock.calls.at(-1)[0]).toMatch(/Nothing was confirmed/)
  })

  const openBox = async (name, button = 'Change') => {
    await act(async () => { fireEvent.click(within(row(name)).getByRole('button', { name: button })) })
    return screen.getByRole('dialog')
  }

  it('changes the category in two clicks: one request for the payee, and the keyboard goes to the next row', async () => {
    await renderCheck()
    const box = await openBox('BAKERY')
    expect(box).toHaveAccessibleName('Category for all 2 from BAKERY')
    await act(async () => { fireEvent.click(within(box).getByRole('option', { name: 'Transport > Fuel' })) })
    expect(mockApi.post.mock.calls).toEqual([['/annotations/bulk-label', {
      transaction_ids: ['t1', 't2'], label: { category: 'Transport', subcategory: 'Fuel', tags: [] },
      seen: ['t1', 't2'].map(id => ({ transaction_id: id, category: 'Food', subcategory: null, source: 'llm' })),
    }]])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument()
    expect(screen.queryByRole('group', { name: /Payment to/ })).not.toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[0]).toBe('Categorised as Transport > Fuel, and 1 more from BAKERY')
    expect(toast.mock.calls.at(-1)[2].action.label).toBe('Undo')
    // The row and not its Yes: one more Enter must not answer for the next payee.
    await waitFor(() => expect(row('FERRY')).toHaveFocus())
  })

  it('offers the other suggestions first, and not the one the row shows', async () => {
    queue = [card('DINER', { suggestions: [
      { category: 'Food', subcategory: null, reason: 'Our best guess' },
      { category: 'Transport', subcategory: 'Fuel', reason: 'You chose this 2 times for DINER' },
      { category: 'Transport', subcategory: null, reason: 'Best match for this kind of transaction' },
    ] }), ...sixAndMore()]
    await renderCheck()
    const box = await openBox('DINER')
    const offered = within(within(box).getByRole('group', { name: 'Suggestions' })).getAllByRole('option')
    expect(offered.map(o => o.textContent)).toEqual([
      'Transport > FuelYou chose this 2 times for DINER', 'Transport',
    ])
  })

  it('answers a row with no category the same way, from Choose', async () => {
    await renderCheck()
    const box = await openBox('MYSTERY', 'Choose')
    expect(box).toHaveAccessibleName('Category for MYSTERY')
    await act(async () => { fireEvent.click(within(box).getByRole('option', { name: 'Food' })) })
    expect(mockApi.post.mock.calls[0][1]).toMatchObject({ transaction_ids: ['t6'], label: { category: 'Food', subcategory: null, tags: [] } })
  })

  const pickIn = (box, name) => act(async () => { fireEvent.click(within(box).getByRole('option', { name })) })
  const refusal = (message, body) => Object.assign(new Error(message), { status: 409, body })

  it('says in the open box why the answer was not saved, and never moves to the Yes that was just turned down', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('no'), { status: 500 }))
    await renderCheck()
    const box = await openBox('KIOSK')
    await pickIn(box, 'Transport')
    expect(within(box).getByRole('alert')).toHaveTextContent("Couldn't save that.")
    expect(toast).not.toHaveBeenCalled()
    expect(box).toContainElement(document.activeElement)
  })

  it('reads the list again when the answer is refused, and says why where the row has gone with it', async () => {
    mockApi.post.mockImplementation(() => {
      queue = queue.filter(it => it.payee !== 'KIOSK')
      return Promise.reject(refusal('You have answered this elsewhere in the meantime. Nothing was changed.'))
    })
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    expect(served).toBe(2)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(toast.mock.calls.map(c => c[0])).toEqual(['You have answered this elsewhere in the meantime. Nothing was changed.'])
    await waitFor(() => expect(row('MOREAU')).toHaveFocus())
  })

  it('keeps the box, with the reason, where the row is still waiting after a refusal', async () => {
    mockApi.post.mockRejectedValue(refusal('July is closed.'))
    await renderCheck()
    const box = await openBox('KIOSK')
    await pickIn(box, 'Transport')
    expect(served).toBe(2)
    expect(within(screen.getByRole('dialog')).getByRole('alert')).toHaveTextContent('July is closed.')
    expect(toast).not.toHaveBeenCalled()
  })

  it('takes no Change while an undo is running', async () => {
    await renderCheck()
    await act(async () => { fireEvent.click(within(row('FERRY')).getByRole('button', { name: 'Yes' })) })
    mockApi.post.mockReturnValue(new Promise(() => {}))
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    const change = within(row('KIOSK')).getByRole('button', { name: 'Change' })
    expect(change).toHaveAttribute('aria-disabled', 'true')
    await act(async () => { fireEvent.click(change) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('leaves out what a run settled while the answer was being saved, and does not say the answered row went', async () => {
    let saved
    mockApi.post.mockReturnValue(new Promise(resolve => { saved = resolve }))
    const ranTo = await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    await ranTo(queue.filter(it => !['KIOSK', 'MOREAU'].includes(it.payee)))
    expect(screen.queryByRole('listitem', { name: 'MOREAU' })).not.toBeInTheDocument()
    expect(toast).not.toHaveBeenCalled()
    await act(async () => { saved({ updated: 1, reevaluated: [], change_id: 'u1' }) })
    expect(screen.queryByRole('listitem', { name: 'MOREAU' })).not.toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'KIOSK' })).not.toBeInTheDocument()
    expect(row('MYSTERY')).toBeInTheDocument()
    expect(toast.mock.calls.map(c => c[0])).toEqual(['Categorised as Transport'])
  })

  const others = [
    { transaction_id: 's1', payee: 'KIOSK', txn_date: '2026-07-01', amount: 50, debit_credit: 'debit', category: 'Food', differs: true },
    { transaction_id: 's2', payee: 'KIOSK', txn_date: '2026-07-02', amount: 60, debit_credit: 'debit', category: 'Food', differs: true },
    { transaction_id: 's3', payee: 'KIOSK', txn_date: '2026-07-03', amount: 60, debit_credit: 'debit', category: 'Transport', differs: false },
  ]
  const withOthers = () => {
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.includes('/similar') ? Promise.resolve(others) : path === '/transactions/t6' ? Promise.resolve({ annotation_id: 'a-new' }) : get(path)))
  }

  it('says how many others of the payee are in another category, and changes them only when asked', async () => {
    withOthers()
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    expect(mockApi.get).toHaveBeenCalledWith('/annotations/a-t4/similar?same_payee=true')
    const [message, , options] = toast.mock.calls.at(-1)
    expect(message).toBe('Categorised as Transport. 2 others from KIOSK are in another category.')
    expect([options.action.label, options.also.label]).toEqual(['Undo', 'Change them too'])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await act(async () => { options.also.onClick() })
    const ask = screen.getByRole('dialog', { name: /Apply "Transport" to similar/ })
    mockApi.post.mockResolvedValue({ applied: 2, skipped: 0, change_id: 'u2' })
    await act(async () => { fireEvent.click(within(ask).getByRole('button', { name: 'Apply to 2 transactions' })) })
    expect(mockApi.post).toHaveBeenLastCalledWith('/annotations/a-t4/apply-to-similar', { transaction_ids: ['s1', 's2'] })

    // Two things done, two steps back.
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/u2/undo')
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    expect(mockApi.post).toHaveBeenLastCalledWith('/changes/u1/undo')
  })

  it('closes on the save, and adds the others to the message when they are known', async () => {
    let found
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.includes('/similar') ? new Promise(resolve => { found = resolve }) : get(path)))
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(toast.mock.calls.map(c => c[0])).toEqual(['Categorised as Transport'])
    expect(within(row('FERRY')).getByRole('button', { name: 'Change' })).not.toHaveAttribute('aria-disabled')
    await act(async () => { found(others) })
    expect(toast.mock.calls.at(-1)[0]).toBe('Categorised as Transport. 2 others from KIOSK are in another category.')
  })

  it('says the others in a message of their own once another answer has been given', async () => {
    let found
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.includes('/similar') ? new Promise(resolve => { found = resolve }) : get(path)))
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    await act(async () => { fireEvent.click(within(row('FERRY')).getByRole('button', { name: 'Yes' })) })
    await act(async () => { found(others) })
    const [message, , options] = toast.mock.calls.at(-1)
    expect(message).toBe('2 others from KIOSK are not in Transport.')
    expect([options.key, options.action.label, options.also]).toEqual(['check-others', 'Change them too', undefined])
  })

  it('does not offer the others of an answer that was taken back meanwhile', async () => {
    let found
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.includes('/similar') ? new Promise(resolve => { found = resolve }) : get(path)))
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    await act(async () => { found(others) })
    expect(toast.mock.calls.at(-1)[0]).toBe('Undone')
  })

  it('brings the message with Undo back after "No thanks"', async () => {
    withOthers()
    await renderCheck()
    await pickIn(await openBox('KIOSK'), 'Transport')
    await act(async () => { toast.mock.calls.at(-1)[2].also.onClick() })
    toast.mockClear()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'No thanks' })) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(toast.mock.calls.map(([message, , { action, also }]) => [message, action.label, also])).toEqual([['Categorised as Transport', 'Undo', undefined]])
  })

  it('holds the finish while the others of the last payee are on offer', async () => {
    withOthers()
    queue = Array.from({ length: 6 }, () => card('KIOSK'))
    await renderCheck()
    const box = await openBox('KIOSK')
    queue = []
    await pickIn(box, 'Transport')
    const { also, onGone } = toast.mock.calls.at(-1)[2]
    expect(also.label).toBe('Change them too')
    expect(screen.getByRole('link', { name: 'Back to This month' })).toBeInTheDocument()
    await act(async () => { onGone(); also.onClick() })
    expect(screen.getByRole('dialog', { name: /Apply "Transport" to similar/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to This month' })).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'No thanks' })) })
    expect(screen.queryByRole('link', { name: 'Back to This month' })).not.toBeInTheDocument()
  })

  it('looks for the others of a payee that had no category too', async () => {
    withOthers()
    await renderCheck()
    await pickIn(await openBox('MYSTERY', 'Choose'), 'Transport')
    expect(mockApi.get).toHaveBeenCalledWith('/annotations/a-new/similar?same_payee=true')
    expect(toast.mock.calls.at(-1)[0]).toBe('Categorised as Transport. 2 others from MYSTERY are in another category.')
  })

  it('keeps the tags and counts as confirmed when the same category is picked', async () => {
    queue = Array.from({ length: 6 }, () => card('BAKERY', { tags: ['work'] }))
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => (path.startsWith('/annotations/review-queue/counts')
      ? Promise.resolve({ unsorted: 0, guesses: queue.length, set_aside: 1, set_aside_unsorted: 0, months: {} }) : get(path)))
    await renderCheck()
    const box = await openBox('BAKERY')
    queue = []
    await pickIn(box, 'Food')
    expect(mockApi.post.mock.calls[0][1].label).toEqual({ category: 'Food', subcategory: null })
    expect(await screen.findByText('You checked 6 transactions.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Look back at your answers' }))
    expect(await screen.findByText('You confirmed Food.')).toBeInTheDocument()
  })

  it('puts a payee back where it was after an undo', async () => {
    await renderCheck()
    const names = () => screen.getAllByRole('listitem').map(li => li.getAttribute('aria-label')).filter(Boolean)
    const before = names()
    const all = queue
    queue = all.filter(it => it.payee !== 'KIOSK')
    await pickIn(await openBox('KIOSK'), 'Transport')
    queue = all
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    await waitFor(() => expect(names()).toEqual(before))
  })

  it('closes the box of a row that is settled meanwhile, says so, and goes to the next row', async () => {
    await renderCheck()
    await openBox('KIOSK')
    queue = queue.filter(it => it.payee !== 'KIOSK')
    await act(async () => { window.dispatchEvent(new CustomEvent('fc:undone', { detail: { ids: [], transactions: [] } })) })
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(toast.mock.calls.map(c => c[0])).toEqual(['KIOSK no longer needs checking.'])
    await waitFor(() => expect(row('MOREAU')).toHaveFocus())
  })

  it('goes to the card to add a category, with the words typed', async () => {
    await renderCheck()
    const box = await openBox('KIOSK')
    fireEvent.change(within(box).getByRole('combobox'), { target: { value: 'pottery' } })
    await act(async () => { fireEvent.click(within(box).getByRole('button', { name: 'Add a new category' })) })
    const field = within(screen.getByRole('group', { name: 'Payment to KIOSK' })).getByRole('combobox')
    expect(field).toHaveValue('pottery')
    expect(field).toHaveFocus()
    expect(screen.getByRole('option', { name: 'Create category "pottery"' })).toBeInTheDocument()
  })

  it.each(['BAKERY', 'KIOSK'])('takes the keyboard to the card of %s from More options', async name => {
    await renderCheck()
    fireEvent.click(within(await openBox(name)).getByRole('button', { name: 'More options' }))
    await waitFor(() => expect(screen.getByRole('group', { name: `Payment to ${name}` })).toHaveFocus())
  })

  it('closes the box when its button is pressed again', async () => {
    await renderCheck()
    await openBox('KIOSK')
    const button = within(row('KIOSK')).getByRole('button', { name: 'Change' })
    expect(button).toHaveAttribute('aria-expanded', 'true')
    await act(async () => { fireEvent.click(button) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(button).toHaveAttribute('aria-expanded', 'false')
  })

  it('opens the full card from the box, and comes back', async () => {
    await renderCheck()
    const box = await openBox('KIOSK')
    fireEvent.click(within(box).getByRole('button', { name: 'More options' }))
    expect(screen.getByRole('group', { name: 'Payment to KIOSK' })).toBeInTheDocument()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the list' }))
    expect(row('KIOSK')).toBeInTheDocument()
  })

  it('leads from the box to the card for a possible transfer, and never offers it as a category', async () => {
    queue = [card('MOVED', { suggestions: [
      { category: 'Self Transfers', subcategory: null, reason: 'Same amount', pair_with: 't9', title: 'Moved to savings' },
      { category: 'Food', subcategory: null, reason: 'x' },
    ] }), ...sixAndMore()]
    await renderCheck()
    const box = await openBox('MOVED')
    expect(within(box).queryByRole('group', { name: 'Suggestions' })).not.toBeInTheDocument()
    fireEvent.click(within(box).getByRole('button', { name: 'Pair with another transaction' }))
    expect(screen.getByRole('button', { name: /Moved to savings/ })).toBeInTheDocument()
  })

  it('offers Choose, not Yes, where there is no guess to agree with', async () => {
    await renderCheck()
    expect(within(row('MYSTERY')).queryByRole('button', { name: 'Yes' })).not.toBeInTheDocument()
    expect(within(row('MYSTERY')).getByRole('button', { name: 'Choose' })).toBeInTheDocument()
  })

  it('never merges two categories of one payee into one answer', async () => {
    queue = [...sixAndMore(), card('BAKERY', { category: 'Transport', suggestions: [] })]
    await renderCheck()
    const rows = screen.getAllByRole('listitem', { name: 'BAKERY' })
    expect(rows.map(r => r.textContent)).toEqual([expect.stringContaining('Food?'), expect.stringContaining('Transport?')])
  })

  it('stays a list once opened, even when five or fewer are left', async () => {
    await renderCheck()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 3' }))
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(screen.getAllByRole('listitem', { name: /KIOSK|MOREAU|MYSTERY/ })).toHaveLength(3)
    expect(screen.queryByRole('group', { name: /Payment to/ })).not.toBeInTheDocument()
  })

  it.each([['shown', 0], ['beyond the first eight', 9]])('puts the keyboard on the payee an undo brought back, %s', async (_name, before) => {
    const earlier = Array.from({ length: before }, (_, i) => card(`SHOP${i}`, { category: null, suggestions: [] }))
    const back = card('ZEBRA', { category: null, suggestions: [] })
    queue = [...earlier, ...sixAndMore()]
    queue.splice(before, 0, back)
    const all = queue
    await renderCheck()
    queue = all.filter(it => it !== back)
    if (before) fireEvent.click(screen.getByRole('button', { name: /^Show \d+ more/ }))
    await act(async () => { fireEvent.keyDown(within(row('ZEBRA')).getByRole('button', { name: 'Choose' }), { key: 's' }) })
    queue = all
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    await waitFor(() => expect(within(row('ZEBRA')).getByRole('button', { name: 'Choose' })).toHaveFocus())
  })

  it('leaves the answer keys alone while the list is showing', async () => {
    await renderCheck()
    fireEvent.keyDown(window, { key: 'Enter' })
    fireEvent.keyDown(window, { key: 's' })
    expect(mockApi.post).not.toHaveBeenCalled()
  })
})

describe('Who is this?', () => {
  const PEER = { category: 'Transfers', subcategory: 'Peer Transfer' }
  const FAMILY = { category: 'Transfers', subcategory: 'Family' }
  let posts
  let answered
  beforeEach(() => {
    toast.clear = vi.fn()
    localStorage.clear()
    posts = []
    answered = body => Promise.resolve({
      person: { id: 'p1', name: body.name, relationship: body.relationship }, label: body.relationship === 'family' ? FAMILY : PEER,
      moved: [...body.transaction_ids, 'x1', 'x2'], stayed: [], consequence: null, change_id: 'person',
    })
    const get = mockApi.get.getMockImplementation()
    mockApi.get.mockImplementation(path => {
      if (path === '/categories') {
        return Promise.resolve([
          { id: 1, name: 'Transfers', parent_id: null }, { id: 2, name: 'Peer Transfer', parent_id: 1 }, { id: 3, name: 'Family', parent_id: 1 },
        ])
      }
      if (path.startsWith('/people/suggest')) return Promise.resolve({ payee: '=moreau', name: 'Moreau', existing: null, namesake: null })
      return get(path)
    })
    mockApi.post.mockImplementation((path, body) => {
      posts.push([path, body])
      if (path === '/annotations/bulk-label') {
        queue = queue.filter(it => !body.transaction_ids.includes(it.transaction_id))
        return Promise.resolve({ updated: 1, reevaluated: [], change_id: `label ${body.label.subcategory}` })
      }
      if (path === '/people/who') {
        return answered(body).then(res => {
          queue = queue.filter(it => !body.transaction_ids.includes(it.transaction_id))
          return res
        })
      }
      if (path === '/annotations/confirm-guesses') {
        queue = queue.filter(it => !body.items.some(i => i.transaction_id === it.transaction_id))
        return Promise.resolve({ updated: body.items.length, reevaluated: [], change_id: 'yes' })
      }
      return Promise.resolve({ restored: 1 })
    })
  })
  const openBox = async name => {
    fireEvent.click(within(row(name)).getByRole('button', { name: 'Change' }))
    return screen.findByRole('dialog', { name: /^Category for/ })
  }
  const pick = async name => {
    const box = await openBox(name)
    const option = await within(box).findByRole('option', { name: 'Transfers > Peer Transfer' })
    await act(async () => { fireEvent.click(option) })
  }
  const press = name => act(async () => { fireEvent.click(within(screen.getByRole('dialog', { name: 'Who is this?' })).getByRole('button', { name })) })

  const nothingSaved = () => {
    expect(posts).toEqual([])
    expect(toast).not.toHaveBeenCalled()
    expect(localStorage.getItem('fc_who_asked')).toBeNull()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  }
  const beside = () => fireEvent.click(document.querySelector('[data-who-shield]'))

  it('is asked in the same box before anything is saved, and "Save anyway" saves the category alone', async () => {
    await renderCheck()
    await pick('MOREAU')
    expect(posts).toEqual([])
    expect(screen.getByRole('dialog', { name: 'Who is this?' })).toBeInTheDocument()
    expect(screen.queryByRole('option')).not.toBeInTheDocument()
    expect(toast.clear).toHaveBeenCalledWith()
    await press('Save anyway')
    expect(posts.map(p => p[0])).toEqual(['/annotations/bulk-label'])
    expect(screen.queryByRole('listitem', { name: 'MOREAU' })).not.toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[0]).toMatch(/^Categorised as Transfers > Peer Transfer/)
    expect(toast.mock.calls.at(-1)[2].action.label).toBe('Undo')
  })

  it('answers with one press, category and person in one save, and one Z takes back both', async () => {
    await renderCheck()
    await pick('MOREAU')
    await press('Family')
    expect(posts).toEqual([['/people/who', {
      transaction_ids: ['t5'], name: 'Moreau', relationship: 'family', known_id: null,
      label: { category: 'Transfers', subcategory: 'Peer Transfer', tags: [] },
      seen: [expect.objectContaining({ transaction_id: 't5', category: 'Food' })],
    }]])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.queryByRole('listitem', { name: 'MOREAU' })).not.toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[0]).toBe('Moreau is in People as family. 3 transactions are now Family.')
    await waitFor(() => expect(row('MYSTERY')).toHaveFocus())
    await act(async () => { fireEvent.keyDown(window, { key: 'z' }) })
    expect(posts.slice(1).map(p => p[0])).toEqual(['/changes/person/undo'])
  })

  it.each([
    ['a press beside it', beside],
    ['Escape', () => fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
    ['Cancel', () => fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
  ])('%s saves nothing, after a pick and after a Yes, and it is asked again', async (_how, leave) => {
    queue = sixAndMore()
    queue = guess()
    await renderCheck()
    const answers = [() => pick('MOREAU'), () => act(async () => { fireEvent.click(within(row('MOREAU')).getByRole('button', { name: 'Yes' })) })]
    for (const answer of [...answers, ...answers]) {
      await answer()
      expect(screen.getByRole('dialog', { name: 'Who is this?' })).toBeInTheDocument()
      await act(async () => { leave() })
      nothingSaved()
      expect(within(row('MOREAU')).getByRole('button', { name: 'Yes' })).toBeEnabled()
    }
  })

  it('is not asked again about the payee after "Save anyway"', async () => {
    queue = [...sixAndMore(), card('MOREAU', { group_key: 'MOREAU|credit', debit_credit: 'credit', payee: 'MOREAU 2' })]
    await renderCheck()
    await pick('MOREAU')
    await press('Save anyway')
    await waitFor(() => expect(row('MYSTERY')).toHaveFocus())
    await pick('MOREAU 2')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(posts.map(p => p[0])).toEqual(['/annotations/bulk-label', '/annotations/bulk-label'])
  })

  it('goes with its row when that was answered elsewhere', async () => {
    await renderCheck()
    await pick('MOREAU')
    queue = queue.filter(it => it.payee !== 'MOREAU')
    await act(async () => { announceDecided(['t9']) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(posts).toEqual([])
    expect(toast.mock.calls.map(c => c[0])).toEqual(['MOREAU no longer needs checking.'])
  })

  it('is asked in a dialog over the card, which stays when it is closed', async () => {
    queue = [card('MOREAU', { payee_kind: 'person', suggestions: [{ ...PEER, reason: 'You chose this once' }] })]
    await renderCheck()
    await act(async () => { fireEvent.keyDown(window, { key: '1' }) })
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
    await press('Cancel')
    nothingSaved()
    expect(screen.getByRole('group', { name: /Payment to/, hidden: true })).toBeInTheDocument()
    await act(async () => { fireEvent.keyDown(window, { key: 'Enter' }) })
    await press('Friend')
    expect(posts.map(p => p[0])).toEqual(['/people/who'])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(toast.mock.calls.at(-1)[2].action.changes).toEqual(['person'])
  })

  const guess = (category = 'Transfers', subcategory = 'Peer Transfer') => queue.map(it => (it.group_key?.startsWith('MOREAU') ? { ...it, category, subcategory } : it))

  it('is asked at a single Yes too, and never at Confirm many', async () => {
    queue = sixAndMore()
    queue = guess()
    await renderCheck()
    const item = row('MOREAU')
    await act(async () => { fireEvent.click(within(item).getByRole('button', { name: 'Yes' })) })
    expect(screen.getByRole('dialog', { name: 'Who is this?' })).toBeInTheDocument()
    await press('Friend')
    expect(posts.map(p => p[0])).toEqual(['/people/who'])
    expect(toast.mock.calls.at(-1)[2].action.changes).toEqual(['person'])
    await waitFor(() => expect(row('MYSTERY')).toHaveFocus())
    posts.length = 0
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Confirm \d/ })) })
    expect(posts).toHaveLength(1)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('counts the row until its answer is saved', async () => {
    queue = [...sixAndMore().map(it => (it.payee === 'BAKERY' ? { ...it, ...PEER } : it))]
    await renderCheck()
    const shown = () => [screen.getByRole('heading', { level: 1 }), screen.getByRole('button', { name: /^Confirm \d/ })]
      .map(el => Number(el.textContent.match(/\d+/)[0]))
    expect(shown()).toEqual([6, 3])
    await act(async () => { fireEvent.click(within(row('BAKERY')).getByRole('button', { name: 'Yes' })) })
    expect(shown()).toEqual([6, 3])
    await press('Save anyway')
    expect(posts.map(p => p[0])).toEqual(['/annotations/confirm-guesses'])
    expect(shown()).toEqual([4, 1])
  })

  it('has one answer after Family', async () => {
    await renderCheck()
    const option = await within(await openBox('MOREAU')).findByRole('option', { name: 'Transfers > Family' })
    await act(async () => { fireEvent.click(option) })
    expect(within(screen.getByRole('dialog')).getAllByRole('button').map(b => b.textContent)).toEqual(['Add as family', 'Save', 'Save anyway', 'Cancel'])
  })

  it('stays while it saves, whatever asks it to close, and says why when it was not saved', async () => {
    let refuse
    answered = () => new Promise((_, reject) => { refuse = reject })
    await renderCheck()
    await pick('MOREAU')
    await press('Friend')
    const box = screen.getByRole('dialog', { name: 'Who is this?' })
    fireEvent.keyDown(box, { key: 'Escape' })
    fireEvent.click(document.querySelector('[data-who-shield]'))
    expect(screen.getByRole('dialog', { name: 'Who is this?' })).toBeInTheDocument()
    await act(async () => { refuse(new Error('down')) })
    expect(within(screen.getByRole('dialog')).getByLabelText('Name')).toHaveAccessibleDescription(/Couldn't save that/)
    expect(localStorage.getItem('fc_who_asked')).toBeNull()
  })

  it('saves nothing when the page is left with the question open', async () => {
    await renderCheck()
    await pick('MOREAU')
    await act(async () => { cleanup() })
    nothingSaved()
  })

  it("offers the payee's others after an answer, the person's own earlier ones with them", async () => {
    const get = mockApi.get.getMockImplementation()
    const other = { transaction_id: 'x9', payee: 'MOREAU', txn_date: '2026-09-04', amount: 90, debit_credit: 'debit', category: 'Shopping', differs: true, own: true }
    mockApi.get.mockImplementation(path => (path.includes('/similar') ? Promise.resolve(path.includes('own=true') ? [other] : []) : get(path)))
    await renderCheck()
    await pick('MOREAU')
    await press('Friend')
    await waitFor(() => expect(toast.mock.calls.at(-1)[0]).toMatch(/^Moreau is in People as a friend\. 3 transactions are now Peer Transfer\. 1 other .*in another category\.$/))
    const { also, action } = toast.mock.calls.at(-1)[2]
    expect(action.changes).toEqual(['person'])
    await act(async () => { also.onClick() })
    expect(screen.getByText(/currently Shopping, your own answer/)).toBeInTheDocument()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply to 1 transaction' })) })
    expect(posts.at(-1)[1]).toEqual({ transaction_ids: ['x9'], own: true })
  })
})

describe('Check on one month', () => {
  const twoMonths = () => [
    ...sixAndMore(),
    ...Array.from({ length: 6 }, (_, i) => card(`JULY${i}`, { txn_date: '2026-07-04' })),
  ]
  const choice = () => screen.getByRole('combobox', { name: 'Month to check' })

  it('lists, counts and confirms that month alone', async () => {
    queue = twoMonths()
    await renderCheck('/check?month=2026-07')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('6 transactions to check')
    expect(choice()).toHaveValue('2026-07')
    expect(within(choice()).getAllByRole('option').map(o => o.textContent)).toEqual(['All months (12)', expect.stringMatching(/^October.* \(6\)$/), expect.stringMatching(/^July[^(]*$/)])
    expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Confirm 6' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(1))
    expect(mockApi.post.mock.calls[0][1].items.map(it => it.transaction_id)).toEqual(queue.slice(6).map(it => it.transaction_id))
    expect(screen.getByRole('link', { name: 'Finish later' })).toHaveAttribute('href', '/month/2026-07')
  })

  it('goes from every month to one, and the keyboard stays on the choice', async () => {
    queue = twoMonths()
    await renderCheck()
    expect(choice()).toHaveValue('')
    expect(choice()).toHaveDisplayValue('All months')
    await act(async () => { fireEvent.change(choice(), { target: { value: '2026-07' } }) })
    await waitFor(() => expect(screen.queryByRole('listitem', { name: 'BAKERY' })).not.toBeInTheDocument())
    expect(row('JULY0')).toBeInTheDocument()
    expect(choice()).toHaveFocus()
  })

  it.each(['/check', '/check?month=2026-10'])('offers no choice when one month is all there is (%s)', async at => {
    await renderCheck(at)
    expect(screen.queryByRole('combobox', { name: 'Month to check' })).not.toBeInTheDocument()
  })

  it('says a month has nothing left, and leads to the others', async () => {
    queue = sixAndMore()
    render(<MemoryRouter initialEntries={['/check?month=2026-07']}><ReviewQueue /></MemoryRouter>)
    expect(await screen.findByRole('heading', { name: 'Nothing to check in July' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check the other months' })).toHaveAttribute('href', '/check')
  })
})

describe('Check with five or fewer', () => {
  it('shows one at a time', async () => {
    queue = sixAndMore().slice(0, 5)
    await renderCheck()
    expect(screen.getByRole('group', { name: 'Payment to BAKERY' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^Confirm \d/ })).not.toBeInTheDocument()
  })
})
