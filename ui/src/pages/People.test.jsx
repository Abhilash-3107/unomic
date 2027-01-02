import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'
import { Routes, Route } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const noopToast = () => {}
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => noopToast,
}))

import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import People from './People.jsx'
import { announceUndone } from '../lib/undone.js'

// The panel beside the list is drawn from 1024px; jsdom has no width, so a test says which.
function setWide(wide) {
  window.matchMedia = query => ({ matches: wide && query === '(min-width: 1024px)', addEventListener() {}, removeEventListener() {} })
}
const open = async name => fireEvent.click(await screen.findByRole('button', { name: `Open ${name}` }))
const detailOf = name => screen.getByRole('dialog', { name })
const openMatching = () => fireEvent.click(screen.getByRole('button', { name: 'Matching and relationship' }))

function renderPeople(path = '/people') {
  return render(
    <PrivacyProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/people" element={<People />} />
          <Route path="/people/groups" element={<People view="groups" />} />
          <Route path="/transactions" element={<div>Transactions Page</div>} />
        </Routes>
      </MemoryRouter>
    </PrivacyProvider>
  )
}

const PEOPLE = [
  { id: 'p1', name: 'Meena', upi: 'meena', relationship: 'sister', balance: 440, balance_by_group: [{ group_id: 'g1', group_name: 'Coorg stay', net: 440 }], stats: { matched: 3, sent: 500, received: 200 } },
  { id: 'p2', name: 'NoMatch', upi: null, relationship: null, balance: 0, balance_by_group: [], stats: { matched: 0, sent: 0, received: 0 } },
]

// Seven more, all settled, so that the list is long enough for a search box.
const filler = n => Array.from({ length: n }, (_, i) => ({ ...PEOPLE[1], id: `f${i}`, name: `Filler ${i}` }))
const MANY = [...PEOPLE, ...filler(6)]

describe('People', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue(PEOPLE)
  })
  afterEach(() => { delete window.matchMedia })

  it('totals what you are owed and what you owe, and words each balance in the list', async () => {
    mockApi.get.mockResolvedValue([
      PEOPLE[0],
      { ...PEOPLE[1] },
      { ...PEOPLE[0], id: 'p3', name: 'Ravi', balance: -300, balance_by_group: [] },
      { ...PEOPLE[0], id: 'p4', name: 'Sam', balance: -120, balance_by_group: [] },
    ])
    renderPeople()
    const list = await screen.findByRole('list', { name: 'People' })
    expect(screen.getByRole('heading', { name: 'You are owed' }).parentElement).toHaveTextContent('₹440')
    // What you owe two people, added up and written as a figure without a sign.
    expect(screen.getByRole('heading', { name: 'You owe' }).parentElement.textContent).toBe('You owe₹420')
    const [meena, nomatch, ravi] = within(list).getAllByRole('listitem')
    expect(meena).toHaveTextContent('owes you ₹440')
    expect(meena).toHaveTextContent('Coorg stay')
    expect(nomatch).toHaveTextContent('Settled')
    expect(ravi).toHaveTextContent('you owe ₹300')
    expect(within(meena).getByText(/^owes you/).className).toMatch(/positive/)
    expect(within(ravi).getByText(/^you owe/).className).toMatch(/warning/)
  })

  it('keeps the totals whatever the search shows, and finds a person by name or match', async () => {
    mockApi.get.mockResolvedValue(MANY)
    renderPeople()
    await screen.findByText('Meena')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search people' }), { target: { value: 'nomat' } })
    expect(screen.queryByRole('button', { name: 'Open Meena' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'You are owed' }).parentElement).toHaveTextContent('₹440')
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search people' }), { target: { value: 'MEENA' } })
    expect(screen.getByRole('button', { name: 'Open Meena' })).toBeInTheDocument()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search people' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No one matches.')).toBeInTheDocument()
    expect(mockApi.get).toHaveBeenCalledTimes(1)
  })

  it('shows the chosen person beside the list on a wide window, the first one to start with', async () => {
    setWide(true)
    renderPeople()
    expect(await screen.findByRole('region', { name: 'Meena' })).toHaveTextContent('Meena owes you ₹440')
    expect(screen.getByRole('button', { name: 'Open Meena' })).toHaveAttribute('aria-pressed', 'true')
    await open('NoMatch')
    expect(screen.getByRole('region', { name: 'NoMatch' })).toHaveTextContent('Settled')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens a person to the groups their balance is made of, each a link to the group', async () => {
    renderPeople()
    await open('Meena')
    const dialog = detailOf('Meena')
    expect(within(dialog).getAllByText(/Meena owes you/)[0]).toHaveTextContent('Meena owes you ₹440')
    expect(within(dialog).getByRole('link', { name: 'Coorg stay' })).toHaveAttribute('href', '/people/groups?group=g1')
    expect(within(dialog).getByText(/^owes you/)).toHaveTextContent('owes you ₹440')
    expect(dialog).toHaveTextContent('Sent ₹500 and received ₹200 across 3 transactions in your statements, all time.')
    expect(dialog).not.toHaveTextContent(/balance counts/i)
    // Name, matching and relationship wait below until asked for.
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument()
    // Deleting is not one of them: it stays where it can be seen.
    expect(within(dialog).getByRole('button', { name: 'Delete Meena' })).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'View 3 transactions' })).toBeInTheDocument()
  })

  it('renames a person, and keeps the old name when the new one is blank or refused', async () => {
    mockApi.patch.mockResolvedValue({ ...PEOPLE[0], name: 'Mimi', change_id: 'c1' })
    renderPeople()
    await open('Meena')
    const rename = name => fireEvent.click(screen.getByRole('button', { name: `Rename ${name}` }))
    const type = text => fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), { target: { value: text } })
    const save = () => act(async () => { fireEvent.submit(screen.getByRole('form', { name: /^Rename/ })) })
    rename('Meena')
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Meena')
    type('  ')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await save()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Name' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    expect(detailOf('Meena')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Rename Meena' })).toHaveFocus()
    expect(mockApi.patch).not.toHaveBeenCalled()
    rename('Meena')
    type('Raj')
    mockApi.patch.mockRejectedValueOnce(Object.assign(new Error('Raj is already in People.'), { status: 409 }))
    await save()
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Raj')
    mockApi.patch.mockClear()
    mockApi.get.mockResolvedValue([{ ...PEOPLE[0], name: 'Mimi' }, PEOPLE[1]])
    type(' Mimi ')
    await save()
    expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { name: 'Mimi' })
    expect(detailOf('Mimi')).toBeInTheDocument()
    expect(screen.queryByRole('textbox', { name: 'Name' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Open Mimi', hidden: true })).toBeInTheDocument()
  })

  it('takes one payee off a person, and reads the totals again', async () => {
    const kiran = { ...PEOPLE[1], id: 'p7', name: 'Kiran', payees: ['kiran', 'kiran7@okaxis'] }
    mockApi.get.mockResolvedValue([kiran])
    mockApi.patch.mockResolvedValue({ ...kiran, payees: ['kiran7@okaxis'], change_id: 'c1' })
    renderPeople()
    await open('Kiran')
    openMatching()
    mockApi.get.mockResolvedValue([{ ...kiran, payees: ['kiran7@okaxis'] }])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Remove kiran from Kiran' })) })
    expect(mockApi.patch).toHaveBeenCalledWith('/people/p7', { remove_payee: 'kiran' })
    expect(mockApi.get).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('button', { name: 'Remove kiran from Kiran' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Remove kiran7@okaxis from Kiran' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Matching and relationship' })).toHaveFocus()
  })

  it('lists a name that is only a tag read-only, with its balance and no way to edit or delete it', async () => {
    mockApi.get.mockResolvedValue([
      ...PEOPLE,
      { id: 'tag:Alice', name: 'Alice', tag_only: true, upi: null, relationship: null, balance: 150, balance_by_group: [{ group_id: 'g2', group_name: 'Dinner', net: 150 }], stats: { matched: 0, sent: 0, received: 0 } },
    ])
    renderPeople()
    await open('Alice')
    const dialog = detailOf('Alice')
    expect(dialog).toHaveTextContent('Alice owes you ₹150')
    expect(dialog).toHaveTextContent('only a tag on group transactions')
    expect(within(dialog).queryByRole('button', { name: 'Delete Alice' })).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument()
    expect(within(dialog).queryByRole('textbox')).not.toBeInTheDocument()
  })

  it('keeps focus on the link pressed when the view changes, and the Groups view keeps its count', async () => {
    mockApi.get.mockImplementation(path => Promise.resolve(path.startsWith('/groups') ? [{ id: 'g1', name: 'Goa', labels: [], summary: { member_count: 0, settle_up: [] } }] : PEOPLE))
    renderPeople()
    await screen.findByText('Meena')
    // The count reaches the header a render after the list: wait for it.
    expect(await screen.findByText('2 people')).toBeInTheDocument()
    const link = screen.getByRole('link', { name: 'Groups' })
    link.focus()
    fireEvent.click(link)
    expect(await screen.findByText('Goa')).toBeInTheDocument()
    expect(await screen.findByText('1 group')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Groups' })).toHaveFocus()
  })

  it('switches between People and Groups with links, and keeps one h1', async () => {
    renderPeople()
    await screen.findByText('Meena')
    const nav = screen.getByRole('navigation', { name: 'People views' })
    expect(within(nav).getByRole('link', { name: 'People' })).toHaveAttribute('aria-current', 'page')
    expect(within(nav).getByRole('link', { name: 'Groups' })).toHaveAttribute('href', '/people/groups')
    fireEvent.click(within(nav).getByRole('link', { name: 'Groups' }))
    expect(await screen.findByRole('button', { name: 'New group' })).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(document.title).toBe('Groups - Unomic')
    expect(screen.getByRole('link', { name: 'Groups' })).toHaveAttribute('aria-current', 'page')
  })

  it('offers Landlord and shows a relationship the list does not know', async () => {
    setWide(true)
    mockApi.get.mockResolvedValue([
      { id: 'p5', name: 'Amit', upi: 'amit', relationship: 'landlord', balance: 0, balance_by_group: [], stats: { matched: 1, sent: 100, received: 0 } },
      { id: 'p6', name: 'Zoya', upi: 'zoya', relationship: 'cousin', balance: 0, balance_by_group: [], stats: { matched: 1, sent: 100, received: 0 } },
    ])
    renderPeople()
    await screen.findByRole('region', { name: 'Amit' })
    openMatching()
    expect(screen.getByRole('combobox', { name: 'Relationship for Amit' })).toHaveValue('landlord')
    await open('Zoya')
    openMatching()
    expect(screen.getByRole('combobox', { name: 'Relationship for Zoya' })).toHaveValue('cousin')
  })

  it('editing the match sends only the match, so the relationship is left alone', async () => {
    setWide(true)
    mockApi.patch.mockResolvedValue({ ...PEOPLE[0], upi: 'meena.b' })
    renderPeople()
    await screen.findByRole('region', { name: 'Meena' })
    openMatching()
    const box = screen.getByRole('textbox', { name: 'Statement match for Meena' })
    box.focus()
    fireEvent.change(box, { target: { value: 'meena.b' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { upi: 'meena.b' }))
    await waitFor(() => expect(box).toHaveValue('meena.b'))
    expect(mockApi.patch).toHaveBeenCalledTimes(1)
  })

  it('Escape puts the saved match back and saves nothing', async () => {
    setWide(true)
    renderPeople()
    await screen.findByRole('region', { name: 'Meena' })
    openMatching()
    const box = screen.getByRole('textbox', { name: 'Statement match for Meena' })
    box.focus()
    fireEvent.change(box, { target: { value: 'typo' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(box).toHaveValue('meena')
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('changing the relationship sends only the relationship', async () => {
    setWide(true)
    mockApi.patch.mockResolvedValue({ ...PEOPLE[0], relationship: 'friend' })
    renderPeople()
    await screen.findByRole('region', { name: 'Meena' })
    openMatching()
    fireEvent.change(screen.getByRole('combobox', { name: 'Relationship for Meena' }), { target: { value: 'friend' } })
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { relationship: 'friend' }))
  })

  it('shows a search box from eight entries up, not below', async () => {
    mockApi.get.mockResolvedValue(MANY.slice(0, 7))
    const { unmount } = renderPeople()
    await screen.findByText('Meena')
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    unmount()
    mockApi.get.mockResolvedValue(MANY)
    renderPeople()
    expect(await screen.findByRole('searchbox', { name: 'Search people' })).toBeInTheDocument()
  })

  it('says nothing about totals while everyone is settled, and follows a balance that changes', async () => {
    mockApi.get.mockResolvedValue([PEOPLE[1]])
    renderPeople()
    await screen.findByText('NoMatch')
    expect(screen.queryByRole('heading', { name: 'You are owed' })).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'You owe' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Balances count/)).not.toBeInTheDocument()
    // An undo changes the ledger under the page, which reads it again.
    mockApi.get.mockResolvedValue([{ ...PEOPLE[1], balance: -300 }])
    act(() => announceUndone({ ids: ['c1'], transactions: [] }))
    expect(await screen.findByRole('heading', { name: 'You owe' })).toBeInTheDocument()
    // Only the side that is not zero is said.
    expect(screen.queryByRole('heading', { name: 'You are owed' })).not.toBeInTheDocument()
    expect(screen.getByText(/Balances count/)).toBeInTheDocument()
    mockApi.get.mockResolvedValue([PEOPLE[1]])
    act(() => announceUndone({ ids: ['c2'], transactions: [] }))
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'You owe' })).not.toBeInTheDocument())
  })

  it('states what the figures count and over what period', async () => {
    renderPeople()
    await screen.findByText('Meena')
    expect(screen.getByText('Balances count the transactions you put in groups, all time.')).toBeInTheDocument()
    expect(screen.getByText(/Sent and received are all the money/)).toBeInTheDocument()
    expect(screen.queryByText('Net')).not.toBeInTheDocument()
  })

  it('says Settled for a balance under half a rupee, never "₹0"', async () => {
    mockApi.get.mockResolvedValue([
      { ...PEOPLE[0], balance: 0.3, balance_by_group: [] },
      { ...PEOPLE[1], id: 'p4', name: 'Flat', balance: 0 },
    ])
    renderPeople()
    await screen.findByText('Flat')
    expect(screen.getAllByText('Settled')).toHaveLength(2)
    expect(screen.queryByText(/owes you/)).not.toBeInTheDocument()
  })

  it('uses plain hyphens, not em dashes', async () => {
    renderPeople()
    await screen.findByText('NoMatch')
    expect(document.body.textContent).not.toContain('\u2014')
  })

  it('names the page: one h1, the tab, a named list', async () => {
    renderPeople()
    expect(await screen.findByRole('list', { name: 'People' })).toBeInTheDocument()
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(document.title).toBe('People - Unomic')
  })

  it('asks before deleting a person, and deletes', async () => {
    mockApi.delete.mockResolvedValue(null)
    renderPeople()
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Meena' }))
    const confirm = screen.getByRole('dialog', { name: 'Delete person?' })
    fireEvent.click(within(confirm).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(mockApi.delete).toHaveBeenCalledWith('/people/p1'))
  })

  it('names no payment system where it asks how to find someone', async () => {
    setWide(true)
    renderPeople()
    await screen.findByRole('region', { name: 'Meena' })
    openMatching()
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    expect(document.body.innerHTML).not.toMatch(/UPI|their payments/)
  })

  it.each([
    ['Meena', 'NoMatch'],
    ['NoMatch', 'Meena'],
  ])('puts focus on the neighbouring row once %s is deleted', async (gone, next) => {
    setWide(true)
    let left = PEOPLE
    mockApi.get.mockImplementation(() => Promise.resolve(left))
    mockApi.delete.mockImplementation(() => { left = PEOPLE.filter(p => p.name !== gone); return Promise.resolve(null) })
    renderPeople()
    await open(gone)
    fireEvent.click(screen.getByRole('button', { name: `Delete ${gone}` }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete person?' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('button', { name: `Open ${next}` })).toHaveFocus())
    expect(screen.getByRole('region', { name: next })).toBeInTheDocument()
  })

  it('puts focus on Add person when the last person is deleted', async () => {
    let left = [PEOPLE[0]]
    mockApi.get.mockImplementation(() => Promise.resolve(left))
    mockApi.delete.mockImplementation(() => { left = []; return Promise.resolve(null) })
    renderPeople()
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Meena' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete person?' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add person' })).toHaveFocus())
    expect(screen.getByText('No people yet')).toBeInTheDocument()
  })

  it('puts focus on the search box when the one person found is deleted and the list stays long', async () => {
    let left = [...MANY, ...filler(1).map(p => ({ ...p, id: 'x', name: 'Extra' }))]
    mockApi.get.mockImplementation(() => Promise.resolve(left))
    mockApi.delete.mockImplementation(() => { left = left.filter(p => p.id !== 'p1'); return Promise.resolve(null) })
    renderPeople()
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search people' }), { target: { value: 'meena' } })
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Meena' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete person?' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.getByRole('searchbox', { name: 'Search people' })).toHaveFocus())
  })

  it('drops the search with its box when a delete leaves fewer than eight', async () => {
    let left = MANY
    mockApi.get.mockImplementation(() => Promise.resolve(left))
    mockApi.delete.mockImplementation(() => { left = MANY.filter(p => p.id !== 'p1'); return Promise.resolve(null) })
    renderPeople()
    fireEvent.change(await screen.findByRole('searchbox', { name: 'Search people' }), { target: { value: 'meena' } })
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'Delete Meena' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Delete person?' })).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('searchbox')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Open NoMatch' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add person' })).toHaveFocus()
  })

  it('keeps the person open when Escape is pressed in the statement match, below 1024px', async () => {
    renderPeople()
    await open('Meena')
    openMatching()
    const box = screen.getByRole('textbox', { name: 'Statement match for Meena' })
    box.focus()
    fireEvent.change(box, { target: { value: 'typo' } })
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(detailOf('Meena')).toBeInTheDocument()
    expect(box).toHaveValue('meena')
    expect(mockApi.patch).not.toHaveBeenCalled()
    // An untouched field is left first, and the next press closes the person.
    box.focus()
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(detailOf('Meena')).toBeInTheDocument()
    expect(box).not.toHaveFocus()
    fireEvent.keyDown(document.activeElement, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'Meena' })).not.toBeInTheDocument()
  })

  it('has People and Groups links of touch height', async () => {
    renderPeople()
    const nav = await screen.findByRole('navigation', { name: 'People views' })
    for (const link of within(nav).getAllByRole('link')) expect(link).toHaveClass('pointer-coarse:min-h-11')
    await screen.findByText('Meena')
  })

  it('counts people with the right plural', async () => {
    mockApi.get.mockResolvedValue([PEOPLE[0]])
    renderPeople()
    expect(await screen.findByText('1 person')).toBeInTheDocument()
  })

  it('goes from a person to their transactions', async () => {
    renderPeople()
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'View 3 transactions' }))
    expect(await screen.findByText('Transactions Page')).toBeInTheDocument()
  })

  it('says which payee someone is known by, and leads to their transactions without a match', async () => {
    mockApi.get.mockResolvedValue([{ ...PEOPLE[0], upi: null, payees: ['meena verma'] }])
    renderPeople()
    await open('Meena')
    fireEvent.click(screen.getByRole('button', { name: 'Matching and relationship' }))
    expect(screen.getByText('meena verma')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'View 3 transactions' }))
    expect(await screen.findByText('Transactions Page')).toBeInTheDocument()
  })

  it('opens the add-person modal instead of an inline form', async () => {
    renderPeople()
    await waitFor(() => expect(screen.getByText('Meena')).toBeInTheDocument())
    // No modal heading until the trigger is clicked.
    expect(screen.queryByText('Add a person')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    expect(screen.getByText('Add a person')).toBeInTheDocument()
  })
})

describe('People says things once and loses nothing', () => {
  const add = async name => {
    fireEvent.click(screen.getByRole('button', { name: 'Add person' }))
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name' }), { target: { value: name } })
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Add person' })) })
  }

  it('has no count line over an empty list', async () => {
    mockApi.get.mockResolvedValue([])
    renderPeople()
    expect(await screen.findByText('No people yet')).toBeInTheDocument()
    expect(screen.queryByText('0 people')).not.toBeInTheDocument()
  })

  it('shows every person again once one is added during a search', async () => {
    const many = [...PEOPLE, ...filler(6)]
    mockApi.get.mockResolvedValue(many)
    mockApi.post.mockResolvedValue({ id: 'new', name: 'Ravi' })
    renderPeople()
    const box = await screen.findByRole('searchbox', { name: 'Search people' })
    fireEvent.change(box, { target: { value: 'meena' } })
    await add('Ravi')
    expect(box).toHaveValue('')
  })

  it('does not close while a save runs', async () => {
    mockApi.get.mockResolvedValue(PEOPLE)
    let done
    mockApi.post.mockReturnValue(new Promise(resolve => { done = resolve }))
    renderPeople()
    await screen.findByText('Meena')
    await add('Ravi')
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(within(dialog).getByRole('textbox', { name: 'Name' }), { key: 'Escape' })
    expect(screen.getByRole('dialog', { name: 'Add a person' })).toBeInTheDocument()
    await act(async () => { done({ id: 'new', name: 'Ravi' }) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it.each([
    ['a failed connection', new TypeError('Failed to fetch'), "Couldn't add them. Unomic isn't answering."],
    ['a server fault', Object.assign(new Error('Internal Server Error'), { status: 500 }), "Couldn't add them."],
  ])('words %s in its own way', async (_, error, words) => {
    mockApi.get.mockResolvedValue(PEOPLE)
    mockApi.post.mockRejectedValue(error)
    renderPeople()
    await screen.findByText('Meena')
    await add('Ravi')
    expect(screen.getByRole('alert').textContent).toBe(words)
  })
})

describe('People when the API fails', () => {
  it('says the list could not load, never "No people yet", and recovers on Retry', async () => {
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    renderPeople()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your people.")
    expect(screen.queryByText('No people yet')).not.toBeInTheDocument()
    mockApi.get.mockResolvedValue(PEOPLE)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Meena')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})

describe('People duplicates', () => {
  it('shows the refusal inside the add dialog and keeps it open', async () => {
    mockApi.get.mockResolvedValue(PEOPLE)
    mockApi.post.mockRejectedValue(Object.assign(new Error('You already have Meena with the match "meena".'), { status: 409 }))
    renderPeople()
    await screen.findByText('Meena')
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    fireEvent.change(within(dialog).getByPlaceholderText('e.g. Sam'), { target: { value: 'Meena' } })
    fireEvent.change(within(dialog).getByPlaceholderText(/payment ID/), { target: { value: 'meena' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add person' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You already have Meena with the match "meena".')
    expect(screen.getByRole('dialog', { name: 'Add a person' })).toBeInTheDocument()
    // Typing again clears the message.
    fireEvent.change(within(dialog).getByPlaceholderText('e.g. Sam'), { target: { value: 'Meena B' } })
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('does not show the old refusal when the dialog is opened again', async () => {
    mockApi.get.mockResolvedValue(PEOPLE)
    mockApi.post.mockRejectedValue(Object.assign(new Error('You already have Meena.'), { status: 409 }))
    renderPeople()
    await screen.findByText('Meena')
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    const dialog = screen.getByRole('dialog', { name: 'Add a person' })
    fireEvent.change(within(dialog).getByPlaceholderText('e.g. Sam'), { target: { value: 'Meena' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add person' }))
    await within(dialog).findByRole('alert')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: /Add person/i }))
    expect(within(screen.getByRole('dialog', { name: 'Add a person' })).queryByRole('alert')).not.toBeInTheDocument()
  })
})
