import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { useNavigate } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { jobCtx, queue, toast, api } = vi.hoisted(() => ({
  jobCtx: { run: null, ended: null }, queue: { entries: [] }, toast: Object.assign(vi.fn(), { clear: vi.fn() }), api: { get: vi.fn() },
}))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => jobCtx }))
vi.mock('../contexts/AddQueueContext.jsx', () => ({ useAddQueue: () => queue }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))
vi.mock('../lib/api.js', () => ({ api }))

import CategorisingNews from './CategorisingNews.jsx'

const at = (path, state) => <MemoryRouter initialEntries={[{ pathname: path, state }]}><CategorisingNews /></MemoryRouter>
const over = (extra = {}) => ({ id: 1, shown: true, failed: false, stopped: false, ...extra })
async function endedOn(path, ended = over(), state = null) {
  jobCtx.ended = ended
  const view = render(at(path, state))
  await act(async () => {})
  return view
}

describe('CategorisingNews', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    Object.assign(jobCtx, { run: null, ended: null })
    queue.entries = []
    api.get.mockResolvedValue({ unsorted: 3, guesses: 9, set_aside: 2 })
  })

  it('says once that it is done, with what to do next', async () => {
    const { rerender } = await endedOn('/transactions')
    expect(toast).toHaveBeenCalledWith('Categorising is done. 12 transactions to check.', 'success',
      expect.objectContaining({ duration: 0, action: expect.objectContaining({ label: 'Check them' }) }))
    rerender(at('/transactions'))
    await act(async () => {})
    expect(toast).toHaveBeenCalledTimes(1)
  })

  it.each(['/check', '/month', '/month/2026-10'])('offers no second way to Check on %s', async path => {
    await endedOn(path)
    expect(toast.mock.calls[0][2].action).toBeUndefined()
  })

  it('says when nothing is left, and is silent about a count it could not read', async () => {
    api.get.mockResolvedValue({ unsorted: 0, guesses: 0 })
    await endedOn('/transactions')
    expect(toast.mock.calls[0][0]).toBe('Categorising is done. Nothing is left to check.')
    api.get.mockRejectedValue(new Error('down'))
    await endedOn('/people')
    expect(toast.mock.calls[1][0]).toBe('Categorising is done.')
  })

  it('says when the model stopped answering, or the run did, until it is read', async () => {
    await endedOn('/transactions', over({ stopped: true }))
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('Your AI model stopped answering'), 'info', expect.objectContaining({ duration: 0 }))
    await endedOn('/transactions', over({ failed: true }))
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('Categorising stopped before it was done'), 'error', expect.objectContaining({ duration: 0 }))
  })

  it('says once that similar ones could not be matched, until matching has worked again', async () => {
    const done = 'Categorising is done. 12 transactions to check.'
    const unmatched = ' Similar transactions could not be matched this time.'
    // Where nothing is said, it is not used up.
    await endedOn('/transactions', over({ matchingFailed: true, shown: false }))
    for (const matchingFailed of [true, true, false, true]) await endedOn('/transactions', over({ matchingFailed }))
    expect(toast.mock.calls.map(c => c[0])).toEqual([done + unmatched, done, done, done + unmatched])
  })

  it.each([
    ['other', true, 'You changed your AI choice before this finished, so the earlier model was not used for the rest. Use Categorise again on Statements.', 'Open Statements'],
    ['none', true, 'You changed your AI choice before this finished, so the earlier model was not used for the rest.', 'Check them'],
    ['other', false, 'No AI model was in use for this, so only your rules and remembered payees were used. Use Categorise again on Statements.', 'Open Statements'],
  ])('does not blame the model when the choice was changed (now %s, had one: %s)', async (model_changed, ai_active, said, next) => {
    await endedOn('/transactions', over({ earlier: { model_changed, ai_active } }))
    expect(toast).toHaveBeenCalledWith(said, 'info', expect.objectContaining({ duration: 0, action: expect.objectContaining({ label: next }) }))
  })

  it('says both when the model in use failed on another statement', async () => {
    await endedOn('/transactions', over({ stopped: true, earlier: { model_changed: 'other', ai_active: true } }))
    const [said, , { action }] = toast.mock.calls[0]
    expect(said).toMatch(/^You changed your AI choice.* Your AI model stopped answering/)
    expect(action.label).toBe('Check the model')
  })

  it.each([
    ['a run that was over in a moment', '/transactions', over({ shown: false }), [], null],
    ['the adding screen, which says it itself', '/add', over(), [{ status: 'sorted' }], null],
    ['the month that screen opened', '/month/2026-10', over(), [], { added: { categorised: true } }],
    ['more files on their way in', '/transactions', over(), [{ status: 'uploading' }], null],
  ])('is silent for %s', async (_name, path, ended, entries, state) => {
    queue.entries = entries
    await endedOn(path, ended, state)
    expect(toast).not.toHaveBeenCalled()
  })

  it('takes the last message away once the next run is at work', async () => {
    const { rerender } = await endedOn('/transactions')
    toast.clear.mockClear()
    jobCtx.run = { done: 1, total: 30, left: null, slow: false, behind: null, shown: false }
    rerender(at('/transactions'))
    expect(toast.clear).not.toHaveBeenCalled()
    jobCtx.run = { ...jobCtx.run, shown: true }
    rerender(at('/transactions'))
    expect(toast.clear.mock.calls).toEqual([['categorising'], ['categorising-stopped']])
  })

  it('takes "done" away when Check is opened, and keeps what went wrong', async () => {
    let go
    const Go = () => { go = useNavigate(); return null }
    render(<MemoryRouter initialEntries={['/people']}><Go /><CategorisingNews /></MemoryRouter>)
    toast.clear.mockClear()
    act(() => go('/check'))
    expect(toast.clear.mock.calls).toEqual([['categorising']])
  })

  it('tells a screen reader a few times how far it is', async () => {
    jobCtx.run = { done: 42, total: 180, left: 6, slow: false, behind: null, shown: true }
    const { rerender } = await endedOn('/month', null)
    const region = screen.getByText('Categorising 180 transactions.')
    expect(region).toHaveAttribute('aria-live', 'polite')
    jobCtx.run = { ...jobCtx.run, done: 44 }
    rerender(at('/month'))
    expect(region).toHaveTextContent('Categorising 180 transactions.')
    jobCtx.run = { ...jobCtx.run, done: 90 }
    rerender(at('/month'))
    expect(region).toHaveTextContent('Categorising, half done.')
  })
})
