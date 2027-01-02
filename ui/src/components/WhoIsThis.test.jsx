import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))

import WhoIsThis from './WhoIsThis.jsx'
import { findWho, forgetAsked, leftUnanswered, personToken, stillWho, whoMessage } from '../lib/who.js'
import { announceDecided, announceUndone } from '../lib/undone.js'
import { LOOKUP_MS } from '../lib/inTime.js'

const PEER = { category: 'Transfers', subcategory: 'Peer Transfer' }
const FAMILY = { category: 'Transfers', subcategory: 'Family' }
const NEW = { payee: '=tarini kulkarni', name: 'Tarini Kulkarni', existing: null, namesake: null }
const friend = { id: 'p1', name: 'Tarini Kulkarni', relationship: 'friend' }

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
})

describe('what is asked', () => {
  it.each([
    ['a category that is no person', { category: 'Transfers', subcategory: 'Cash' }, NEW, false],
    ['someone new', PEER, NEW, true],
    ['family', FAMILY, NEW, true],
    ['a payee known already', PEER, { ...NEW, existing: friend }, false],
    ['someone in People with nothing said of them', PEER, { ...NEW, existing: { ...friend, relationship: null } }, true],
    ['a payee with no name but its number', PEER, { ...NEW, payee: '=9000000001@ybl', name: '' }, true],
    ['nobody there to ask about', PEER, { ...NEW, payee: null, name: '' }, false],
  ])('%s', async (_case, label, served, asked) => {
    mockApi.get.mockResolvedValue(served)
    expect(Boolean(await findWho('t1', label))).toBe(asked)
  })

  it('asks once for a payee until all data is deleted, and keeps no name in the browser', async () => {
    mockApi.get.mockResolvedValue(NEW)
    leftUnanswered(await findWho('t1', PEER))
    expect(await findWho('t2', FAMILY)).toBeNull()
    expect(JSON.stringify({ ...localStorage }).toLowerCase()).not.toContain('tarini')
    mockApi.get.mockResolvedValue({ ...NEW, payee: '=omkar desai' })
    expect(await findWho('t3', PEER)).not.toBeNull()
    forgetAsked()
    mockApi.get.mockResolvedValue(NEW)
    expect(await findWho('t1', PEER)).not.toBeNull()
  })

  it('is still to be had for an open transaction after it was skipped, until they are known', async () => {
    mockApi.get.mockResolvedValue(NEW)
    leftUnanswered(await findWho('t1', PEER))
    expect(await stillWho('t1', PEER)).toEqual({ ...NEW, transactionId: 't1' })
    expect(await stillWho('t1', { category: 'Food', subcategory: null })).toBeNull()
    mockApi.get.mockResolvedValue({ ...NEW, existing: friend })
    expect(await stillWho('t1', PEER)).toBeNull()
    mockApi.get.mockRejectedValue(new Error('down'))
    expect(await stillWho('t1', PEER)).toBeNull()
  })

  it('asks again once the answer it was left unanswered with is undone', async () => {
    mockApi.get.mockResolvedValue(NEW)
    leftUnanswered(await findWho('t1', PEER))
    announceUndone({ ids: ['c9'], transactions: ['t9'] })
    announceDecided(['t1'])
    expect(await findWho('t1', PEER)).toBeNull()
    announceUndone({ ids: ['c1'], transactions: ['t1', 't2'] })
    expect(await findWho('t1', PEER)).not.toBeNull()
  })

  it('asks nothing when the server does not answer, or not in time', async () => {
    mockApi.get.mockRejectedValue(new Error('down'))
    expect(await findWho('t1', PEER)).toBeNull()
    vi.useFakeTimers()
    try {
      mockApi.get.mockReturnValue(new Promise(() => {}))
      const asking = findWho('t1', PEER)
      await vi.advanceTimersByTimeAsync(LOOKUP_MS)
      expect(await asking).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

it('finds the transactions of a person by their id, when there is something to find them by', () => {
  expect(personToken({ id: 'p1', upi: null, payees: ['kiran'] })).toBe('p1')
  expect(personToken({ id: 'p1', upi: 'kiran', payees: [] })).toBe('p1')
  expect(personToken({ id: 'p1', upi: null })).toBeNull()
})

describe('what an answer did', () => {
  const res = (more = {}) => ({ person: friend, label: PEER, moved: ['a', 'b', 'c', 'd'], stayed: [], consequence: null, ...more })
  it.each([
    ['all of them', res(), 'Tarini Kulkarni is in People as a friend. 4 transactions are now Peer Transfer.'],
    ['one', res({ person: { ...friend, relationship: 'family' }, label: FAMILY, moved: ['a'] }), 'Tarini Kulkarni is in People as family. 1 transaction is now Family.'],
    ['what it does to the figures', res({ person: { ...friend, relationship: 'other' }, moved: ['a'], consequence: 'This transaction will count as spending or income again.' }),
      'Tarini Kulkarni is in People. 1 transaction is now Peer Transfer. This transaction will count as spending or income again.'],
    ['one that was answered elsewhere', res({ label: FAMILY, moved: [], stayed: [{ transaction_id: 'a', category: 'Shopping', subcategory: null }] }),
      'Tarini Kulkarni is in People as a friend. This transaction is in Shopping.'],
    ['one with no category any more', res({ moved: [], stayed: [{ transaction_id: 'a', category: null, subcategory: null }] }),
      'Tarini Kulkarni is in People as a friend. This transaction has no category.'],
  ])('%s', (_case, answer, words) => expect(whoMessage(answer)).toBe(words))
})

describe('the question', () => {
  const show = (found, props = {}) => {
    const all = { onAnswer: vi.fn().mockResolvedValue(), onAnyway: vi.fn(), onClose: vi.fn(), ...props }
    render(<WhoIsThis found={found} {...all} />)
    return all
  }
  const press = name => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })

  it('has the name filled in, and answers with one press', async () => {
    const { onAnswer } = show(NEW)
    expect(screen.getByLabelText('Name')).toHaveValue('Tarini Kulkarni')
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Friend', 'Family', 'Colleague', 'Landlord', 'Save', 'Save anyway', 'Cancel'])
    await press('Friend')
    expect(onAnswer).toHaveBeenCalledWith({ name: 'Tarini Kulkarni', relationship: 'friend', known_id: null })
  })

  it('holds the keyboard itself, so the Enter that picked cannot answer too', () => {
    show(NEW)
    expect(screen.getByRole('group', { name: 'Who is this?' })).toHaveFocus()
  })

  it('takes no second press of a double click, and no press while it saves', async () => {
    fireEvent(document.body, new MouseEvent('pointerdown', { bubbles: true, clientX: 40, clientY: 40 })) // the press that picked the category
    const { onAnswer } = show(NEW, { onAnswer: vi.fn(() => new Promise(() => {})) })
    const friendly = screen.getByRole('button', { name: 'Friend' })
    fireEvent(friendly, new MouseEvent('pointerdown', { bubbles: true, clientX: 40, clientY: 40 }))
    fireEvent.click(friendly, { detail: 1 })
    expect(onAnswer).not.toHaveBeenCalled()
    await press('Friend')
    await press('Family')
    await press('Save anyway')
    expect(onAnswer).toHaveBeenCalledTimes(1)
  })

  it('says that someone of that name is there already, until another name is typed', () => {
    show({ ...NEW, namesake: friend })
    const above = screen.getByText('Already in People as a friend. Your answer goes to them.')
    expect(screen.getByRole('button', { name: 'Friend' }).compareDocumentPosition(above)).toBe(Node.DOCUMENT_POSITION_PRECEDING)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Taru' } })
    expect(screen.queryByText(/Already in People/)).not.toBeInTheDocument()
    expect(mockApi.get).not.toHaveBeenCalled()
  })

  it('says when a new name renames someone in People', () => {
    show({ ...NEW, existing: { ...friend, name: 'Tarini K', relationship: null } })
    expect(screen.getByLabelText('Name')).toHaveValue('Tarini K')
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Tarini' } })
    expect(screen.getByText('This renames Tarini K in People.')).toBeInTheDocument()
  })

  it('has one answer after Family', async () => {
    const { onAnswer } = show(NEW, { family: true })
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Add as family', 'Save', 'Save anyway', 'Cancel'])
    await press('Add as family')
    expect(onAnswer).toHaveBeenCalledWith({ name: 'Tarini Kulkarni', relationship: 'family', known_id: null })
  })

  it('takes what they are as typed, with Enter or Save', async () => {
    const { onAnswer } = show(NEW)
    const typed = screen.getByLabelText('Or type it')
    expect(screen.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-disabled', 'true')
    await press('Save')
    fireEvent.change(typed, { target: { value: '  ' } })
    await act(async () => { fireEvent.submit(typed.form) })
    expect(onAnswer).not.toHaveBeenCalled()
    fireEvent.change(typed, { target: { value: ' Sister ' } })
    await act(async () => { fireEvent.submit(typed.form) })
    expect(onAnswer).toHaveBeenCalledWith({ name: 'Tarini Kulkarni', relationship: 'sister', known_id: null })
  })

  it('can say who in the family it is', async () => {
    const { onAnswer } = show(NEW, { family: true })
    fireEvent.change(screen.getByLabelText('Who exactly?'), { target: { value: 'Mom' } })
    await press('Save')
    expect(onAnswer).toHaveBeenCalledWith({ name: 'Tarini Kulkarni', relationship: 'mom', known_id: null })
  })

  it('offers what they are already, when it is none of the four', () => {
    show({ ...NEW, namesake: { ...friend, relationship: 'dad' } })
    expect(screen.getByText('Already in People as your dad. Your answer goes to them.')).toBeInTheDocument()
    expect(screen.getByLabelText('Or type it')).toHaveValue('Dad')
    fireEvent.change(screen.getByLabelText('Or type it'), { target: { value: '' } })
    expect(screen.getByLabelText('Or type it')).toHaveValue('')
  })

  it('answers for someone it did not show only once it has said who that is', async () => {
    const asha = { id: 'p9', name: 'Asha', relationship: 'sister' }
    const refusal = Object.assign(new Error('Asha is already in People as your sister.'), { status: 409, body: { person: asha } })
    const { onAnswer } = show(NEW, { onAnswer: vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue() })
    const field = screen.getByLabelText('Name')
    fireEvent.change(field, { target: { value: 'asha' } })
    await press('Friend')
    expect(screen.getByText('Already in People as your sister. Your answer goes to them.')).toBeInTheDocument()
    expect(field).not.toHaveAccessibleDescription(/Couldn't/)
    // What a press brought stands under the choices, so that it does not move them.
    const under = screen.getByText(/Already in People/)
    expect(screen.getByRole('button', { name: 'Friend' }).compareDocumentPosition(under)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(screen.getByRole('button', { name: 'Cancel' }).compareDocumentPosition(under)).toBe(Node.DOCUMENT_POSITION_PRECEDING)
    // The buttons stay as they are, and what she is already stands in the field.
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Friend', 'Family', 'Colleague', 'Landlord', 'Save', 'Save anyway', 'Cancel'])
    expect(screen.getByLabelText('Or type it')).toHaveValue('Sister')
    fireEvent.change(field, { target: { value: 'asha r' } })
    expect(screen.queryByText(/Already in People/)).not.toBeInTheDocument()
    expect(screen.getByLabelText('Or type it')).toHaveValue('')
    fireEvent.change(field, { target: { value: 'asha' } })
    await press('Save')
    expect(onAnswer).toHaveBeenLastCalledWith({ name: 'asha', relationship: 'sister', known_id: 'p9' })
    expect(mockApi.get).not.toHaveBeenCalled()
  })

  it('names the person on the screen with the answer', async () => {
    const { onAnswer } = show({ ...NEW, existing: { ...friend, relationship: null } })
    await press('Friend')
    expect(onAnswer).toHaveBeenCalledWith({ name: 'Tarini Kulkarni', relationship: 'friend', known_id: 'p1' })
  })

  it('asks for a name where the line has none', async () => {
    const { onAnswer } = show({ ...NEW, name: '', match: '' })
    await press('Friend')
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Name')).toHaveFocus()
    expect(screen.getByText('Type their name first.')).toBeInTheDocument()
  })

  it('says why it was not saved, and takes another answer', async () => {
    const { onAnswer } = show(NEW, { onAnswer: vi.fn().mockRejectedValueOnce(Object.assign(new Error('You already have Tarini.'), { status: 409 })).mockResolvedValue() })
    await press('Friend')
    await waitFor(() => expect(screen.getByText("Couldn't save that. You already have Tarini.")).toBeInTheDocument())
    await press('Friend')
    expect(onAnswer).toHaveBeenCalledTimes(2)
  })
})
