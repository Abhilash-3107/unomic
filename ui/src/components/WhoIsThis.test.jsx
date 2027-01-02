import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))

import WhoIsThis from './WhoIsThis.jsx'
import { findWho, leftUnanswered, saveWho } from '../lib/who.js'

const PEER = { category: 'Transfers', subcategory: 'Peer Transfer' }
const FAMILY = { category: 'Transfers', subcategory: 'Family' }
const NEW = { name: 'Tarini Kulkarni', match: 'tarini kulkarni', existing: null, matches: 4, namesake: null }
const friend = { id: 'p1', name: 'Tarini Kulkarni', upi: null, relationship: 'friend', can_take_match: true }

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
})

describe('what is asked', () => {
  it.each([
    ['a category that is no person', { category: 'Transfers', subcategory: 'Cash' }, NEW, false],
    ['someone new', PEER, NEW, true],
    ['family', FAMILY, NEW, true],
    ['a payee known already', PEER, { ...NEW, existing: { id: 'p', name: 'T', relationship: 'friend' } }, false],
    ['someone in People with nothing said of them', PEER, { ...NEW, existing: { id: 'p', name: 'T', relationship: null } }, true],
    ['a line that names nobody', PEER, { ...NEW, name: '', match: '' }, true],
  ])('%s', async (_case, label, served, asked) => {
    mockApi.get.mockResolvedValue(served)
    expect(Boolean(await findWho('t1', label))).toBe(asked)
  })

  it('asks once for a payee, and keeps no name in the browser', async () => {
    mockApi.get.mockResolvedValue(NEW)
    leftUnanswered(await findWho('t1', PEER))
    expect(await findWho('t2', FAMILY)).toBeNull()
    expect(JSON.stringify({ ...localStorage }).toLowerCase()).not.toContain('tarini')
    mockApi.get.mockResolvedValue({ ...NEW, match: 'omkar desai' })
    expect(await findWho('t3', PEER)).not.toBeNull()
  })

  it('tells lines that name nobody apart by the transaction', async () => {
    mockApi.get.mockResolvedValue({ ...NEW, match: '' })
    leftUnanswered(await findWho('t1', PEER))
    expect(await findWho('t1', PEER)).toBeNull()
    expect(await findWho('t2', PEER)).not.toBeNull()
  })

  it('asks nothing when the server does not answer', async () => {
    mockApi.get.mockRejectedValue(new Error('down'))
    expect(await findWho('t1', PEER)).toBeNull()
  })
})

describe('saving the answer', () => {
  const ask = (found, label = PEER) => ({ found: { ...found, transactionId: 't1' }, label, transactionIds: ['t1'] })
  const saved = (relationship, label, more = {}) => ({
    id: 'p1', name: 'Tarini Kulkarni', relationship, label, change_id: 'person', updated: 0, consequence: null, ...more,
  })

  it('adds the person, and leaves a category that fits alone', async () => {
    mockApi.post.mockResolvedValue(saved('friend', PEER, { updated: 3 }))
    const out = await saveWho(ask(NEW), { person: null, name: 'Tarini', relationship: 'friend' })
    expect(mockApi.post.mock.calls).toEqual([['/people', { name: 'Tarini', upi: 'tarini kulkarni', relationship: 'friend' }]])
    expect(out).toEqual({
      changes: ['person'], label: PEER,
      message: 'Tarini Kulkarni is in People as a friend, and 3 other transactions were updated.',
    })
  })

  it('then puts the picked transaction where the relationship belongs, as the last change', async () => {
    mockApi.post.mockImplementation(path => Promise.resolve(path === '/people' ? saved('family', FAMILY, { updated: 1 }) : { change_id: 'label' }))
    const out = await saveWho(ask(NEW), { person: null, name: 'Tarini', relationship: 'family' })
    expect(mockApi.post).toHaveBeenLastCalledWith('/annotations/bulk-label', {
      transaction_ids: ['t1'], label: FAMILY, seen: [{ transaction_id: 't1', ...PEER, source: 'manual' }],
    })
    expect([out.changes, out.label]).toEqual([['person', 'label'], FAMILY])
    expect(out.message).toBe('Tarini Kulkarni is in People as family, and 1 other transaction was updated.')
  })

  it('links someone who is there, with the match, and says what it does to the figures', async () => {
    mockApi.patch.mockResolvedValue(saved('landlord', PEER, { updated: 2, consequence: 'These 2 transactions will count as spending or income again.' }))
    const out = await saveWho(ask(NEW), { person: friend, name: 'tarini kulkarni', relationship: 'landlord' })
    expect(mockApi.patch).toHaveBeenCalledWith('/people/p1', { relationship: 'landlord', upi: 'tarini kulkarni' })
    expect(out.message).toBe('Tarini Kulkarni is in People as your landlord, and 2 other transactions were updated. '
      + 'These 2 transactions will count as spending or income again.')
  })

  it('promises nothing and sends no match where the line has none', async () => {
    mockApi.post.mockResolvedValue(saved('other', PEER))
    const out = await saveWho(ask({ ...NEW, match: '' }), { person: null, name: 'Tarini', relationship: 'other' })
    expect(mockApi.post.mock.calls[0][1].upi).toBeNull()
    expect(out.message).toBe('Tarini Kulkarni is in People.')
  })

  it('keeps the person, and says so, when the category could not follow', async () => {
    mockApi.post.mockImplementation(path => (path === '/people' ? Promise.resolve(saved('family', FAMILY)) : Promise.reject(Object.assign(new Error('July is closed.'), { status: 409 }))))
    const out = await saveWho(ask(NEW), { person: null, name: 'Tarini', relationship: 'family' })
    expect([out.changes, out.label]).toEqual([['person'], PEER])
    expect(out.message).toContain("Couldn't change this to Transfers > Family. July is closed.")
  })
})

describe('the question', () => {
  const show = (found, props = {}) => {
    const all = { onAnswer: vi.fn().mockResolvedValue(), onSkip: vi.fn(), ...props }
    render(<WhoIsThis found={{ ...found, transactionId: 't1' }} {...all} />)
    return all
  }
  const press = name => act(async () => { fireEvent.click(screen.getByRole('button', { name })) })

  it('has the name filled in, and answers with one press', async () => {
    const { onAnswer } = show(NEW)
    expect(screen.getByLabelText('Name')).toHaveValue('Tarini Kulkarni')
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['friend', 'family', 'colleague', 'landlord', 'other', 'Skip'])
    await press('friend')
    expect(onAnswer).toHaveBeenCalledWith({ person: null, name: 'Tarini Kulkarni', relationship: 'friend' })
  })

  it('holds the keyboard itself, so the Enter that picked cannot answer too', () => {
    show(NEW)
    expect(screen.getByRole('group', { name: 'Who is this?' })).toHaveFocus()
  })

  it('takes no second press of a double click, and no press while it saves', async () => {
    fireEvent(document.body, new MouseEvent('pointerdown', { bubbles: true, clientX: 40, clientY: 40 })) // the press that picked the category
    const { onAnswer } = show(NEW, { onAnswer: vi.fn(() => new Promise(() => {})) })
    const friendly = screen.getByRole('button', { name: 'friend' })
    fireEvent(friendly, new MouseEvent('pointerdown', { bubbles: true, clientX: 40, clientY: 40 }))
    fireEvent.click(friendly, { detail: 1 })
    expect(onAnswer).not.toHaveBeenCalled()
    await press('friend')
    await press('family')
    await press('Skip')
    expect(onAnswer).toHaveBeenCalledTimes(1)
  })

  it('links to someone of that name instead of adding a second one', async () => {
    const { onAnswer } = show({ ...NEW, namesake: friend })
    expect(screen.getByText('Already in People as a friend. Your answer goes to them.')).toBeInTheDocument()
    await press('friend')
    expect(onAnswer.mock.calls[0][0].person).toEqual(friend)
  })

  it('finds someone by the name just typed, even pressed at once', async () => {
    mockApi.get.mockResolvedValue({ ...NEW, namesake: { ...friend, name: 'Taru' } })
    const { onAnswer } = show(NEW)
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'taru' } })
    await press('friend')
    expect(mockApi.get).toHaveBeenCalledWith('/people/suggest?transaction_id=t1&name=taru')
    expect(onAnswer.mock.calls[0][0].person.name).toBe('Taru')
  })

  it('says who else has the name when they cannot be the same entry, and adds another', async () => {
    const { onAnswer } = show({ ...NEW, namesake: { ...friend, upi: 'tk@okaxis', can_take_match: false } })
    expect(screen.getByText('Someone else in People has this name, found by another match.')).toBeInTheDocument()
    await press('friend')
    expect(onAnswer.mock.calls[0][0].person).toBeNull()
  })

  it('offers what they are already, when it is none of the five', () => {
    show({ ...NEW, namesake: { ...friend, relationship: 'dad' } })
    expect(screen.getByText('Already in People as your dad. Your answer goes to them.')).toBeInTheDocument()
    expect(screen.getAllByRole('button')[0]).toHaveTextContent('dad')
  })

  it('asks for a name where the line has none', async () => {
    const { onAnswer } = show({ ...NEW, name: '', match: '' })
    await press('friend')
    expect(onAnswer).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Name')).toHaveFocus()
    expect(screen.getByText('Type their name first.')).toBeInTheDocument()
  })

  it('says why it was not saved, and takes another answer', async () => {
    const { onAnswer } = show(NEW, { onAnswer: vi.fn().mockRejectedValueOnce(Object.assign(new Error('You already have Tarini.'), { status: 409 })).mockResolvedValue() })
    await press('friend')
    await waitFor(() => expect(screen.getByText("Couldn't save that. You already have Tarini.")).toBeInTheDocument())
    await press('friend')
    expect(onAnswer).toHaveBeenCalledTimes(2)
  })
})
