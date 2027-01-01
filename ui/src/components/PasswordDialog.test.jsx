import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { HashRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn(), upload: vi.fn() },
}))
const { pollJob } = vi.hoisted(() => ({ pollJob: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {}, pollAnnotationJob: pollJob }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => () => {} }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null, watchJobs: () => {} }) }))
vi.mock('../contexts/DemoDataContext.jsx', () => ({ useDemoData: () => ({ refresh: () => {} }) }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ({ months: [], reload: () => {} }) }))
vi.mock('../contexts/PeriodContext.jsx', () => ({ usePeriod: () => ({ setMonth: () => {} }) }))
vi.mock('../contexts/MonthStatesContext.jsx', () => ({ useMonthStates: () => ({ reload: () => {} }) }))
vi.mock('../contexts/PrivacyContext.jsx', () => ({ usePrivacy: () => ({ hidden: false }) }))

import AddStatements from './AddStatements.jsx'
import ConfirmDialog from './ConfirmDialog.jsx'
import { AddQueueProvider, useAddQueue } from '../contexts/AddQueueContext.jsx'

// The server as far as a locked file goes: what opens each file (no entry: it is not
// locked), and another question a file asks once it is open.
let locks
let asks
let sent
const refusal = body => Object.assign(new Error(body.detail), { status: 422, body })
const answerTo = (name, password, form) => {
  if (locks[name] && password !== locks[name]) {
    throw refusal({ needs: ['password'], detail: password ? "That password didn't unlock this PDF. Check it and try again." : 'This PDF is password-protected.' })
  }
  if (asks[name] && !form.get('confirm_overlap')) throw refusal(asks[name])
  return { id: `s-${name}`, account_id: 'a1', account_label: 'Savings', warnings: [], transaction_count: 8, balance_check: { checked: 7, consistent: 7, balanced: true }, sorting_job_id: `j-${name}` }
}

const pdf = name => new File(['%PDF-1.4'], name, { type: 'application/pdf' })
const choose = (...names) => fireEvent.change(document.querySelector('input[type=file]'), { target: { files: names.map(pdf) } })
const popup = () => screen.findByRole('dialog', { name: 'This PDF is locked' })
const gone = () => waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
// It waits about a second after the last key, so a test that typed waits longer.
const field = name => screen.findByLabelText(`Password for ${name}`, {}, { timeout: 3000 })
const passwordsFor = name => sent.filter(s => s.name === name).map(s => s.password)

// Another page: it only says what the queue holds.
function Elsewhere() {
  const { entries, addFiles } = useAddQueue()
  return (
    <>
      <input type="file" multiple onChange={e => addFiles(e.target.files)} />
      <p>{entries.map(e => `${e.file.name}:${e.status}`).join(' ')}</p>
    </>
  )
}
const show = (page = <AddStatements />) => render(
  <AddQueueProvider><HashRouter><main id="main" tabIndex={-1}>{page}</main></HashRouter></AddQueueProvider>,
)

beforeEach(() => {
  vi.clearAllMocks()
  locks = {}
  asks = {}
  sent = []
  mockApi.get.mockResolvedValue([])
  pollJob.mockReturnValue(new Promise(() => {})) // still categorising, unless a test says otherwise
  mockApi.upload.mockImplementation(async (path, form) => {
    const name = form.get('file').name
    sent.push({ name, password: form.get('password'), overlap: form.get('confirm_overlap'), id: form.get('upload_id') })
    return answerTo(name, form.get('password'), form)
  })
})

describe('a locked PDF', () => {
  it('asks for its password in a pop-up, without a word of failure', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    await popup()
    const input = await field('oct.pdf')
    expect(input).toHaveFocus()
    expect(input).toHaveAccessibleDescription(/never store it/)
    expect(screen.queryByText(/Couldn't read/)).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(document.querySelector('.text-negative')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()

    await userEvent.type(input, 'sesame{Enter}')
    await gone()
    expect(passwordsFor('oct.pdf')).toEqual([null, 'sesame'])
    // Still the same upload to the server.
    expect(new Set(sent.map(s => s.id)).size).toBe(1)
    expect(await screen.findByText(/8 transactions added/)).toBeInTheDocument()
    // The pop-up is gone, and so is what had focus: the keyboard is left on the page.
    expect(document.body).not.toHaveFocus()
  })

  it('does not ask the browser or a password manager to keep it', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    const input = await field('oct.pdf')
    expect(input).toHaveAttribute('type', 'password')
    expect(input).toHaveAttribute('autocomplete', 'one-time-code')
    expect(input).not.toHaveAttribute('name')
    expect(input.closest('form')).toBeNull()
  })

  it('stays open and says so when the password is wrong, each time', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    const input = await field('oct.pdf')
    await userEvent.type(input, 'nope')
    await userEvent.click(screen.getByRole('button', { name: 'Open' }))
    expect(await screen.findByRole('alert')).toHaveTextContent("That password didn't unlock this PDF.")
    expect(input).toHaveFocus()
    expect(input).toHaveValue('')
    expect(input).toBeInvalid()
    await userEvent.type(input, 'sesame{Enter}')
    await gone()
  })

  it('sends nothing for an empty password', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), '{Enter}')
    expect(sent).toHaveLength(1)
    await popup()
  })

  it('asks once for several files that share a password, after the open ones went in', async () => {
    locks = { 'oct.pdf': 'sesame', 'dec.pdf': 'sesame' }
    show()
    choose('oct.pdf', 'nov.pdf', 'dec.pdf')
    const input = await field('oct.pdf')
    expect(sent.map(s => s.name)).toEqual(['oct.pdf', 'nov.pdf', 'dec.pdf'])
    expect(input).toHaveAccessibleDescription(/also try it on your other locked file\./)
    await userEvent.type(input, 'sesame{Enter}')
    await waitFor(() => expect(screen.getAllByText(/8 transactions added/)).toHaveLength(3))
    await gone()
    expect(passwordsFor('nov.pdf')).toEqual([null])
    expect(passwordsFor('dec.pdf')).toEqual([null, 'sesame'])
  })

  it('asks again for the ones the password does not open, and blames nobody', async () => {
    locks = { 'oct.pdf': 'sesame', 'nov.pdf': 'barley' }
    show()
    choose('oct.pdf', 'nov.pdf')
    await userEvent.type(await field('oct.pdf'), 'sesame{Enter}')
    const next = await field('nov.pdf')
    expect(next).toHaveValue('')
    await waitFor(() => expect(next).toHaveFocus())
    expect(next).toHaveAccessibleDescription(/The password you gave didn't open this one/)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await userEvent.type(next, 'barley{Enter}')
    await gone()
    expect(passwordsFor('nov.pdf')).toEqual([null, 'sesame', 'barley'])
  })

  it('tries a password that is wrong for the named file on the others too', async () => {
    locks = { 'oct.pdf': 'sesame', 'nov.pdf': 'barley' }
    show()
    choose('oct.pdf', 'nov.pdf')
    await userEvent.type(await field('oct.pdf'), 'barley{Enter}')
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(await field('oct.pdf')).toBeInTheDocument()
    expect(screen.getByText(/8 transactions added/)).toBeInTheDocument()
  })

  it('forgets the password: a file added later is asked about again', async () => {
    locks = { 'oct.pdf': 'sesame', 'nov.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), 'sesame{Enter}')
    await gone()
    choose('nov.pdf')
    await field('nov.pdf')
    expect(passwordsFor('nov.pdf')).toEqual([null])
  })

  it('leaves one out and goes on to the next', async () => {
    locks = { 'oct.pdf': 'sesame', 'nov.pdf': 'barley' }
    show()
    choose('oct.pdf', 'nov.pdf')
    await field('oct.pdf')
    await userEvent.click(screen.getByRole('button', { name: 'Leave it out' }))
    const next = await field('nov.pdf')
    await waitFor(() => expect(next).toHaveFocus())
    expect(screen.queryByText('oct.pdf')).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Leave it out' }))
    await gone()
    expect(screen.queryByText('nov.pdf')).not.toBeInTheDocument()
    expect(document.body).not.toHaveFocus()
    expect(sent).toHaveLength(2)
  })

  it('Escape puts the question aside, and the row brings it back', async () => {
    locks = { 'oct.pdf': 'sesame', 'nov.pdf': 'sesame' }
    show()
    choose('oct.pdf', 'nov.pdf')
    await userEvent.type(await field('oct.pdf'), 'half typed{Escape}')
    await gone()
    expect(screen.getAllByText(/Locked\. It needs its password\./)).toHaveLength(2)
    await userEvent.click(screen.getByRole('button', { name: 'Enter the password for nov.pdf' }))
    const input = await field('nov.pdf')
    expect(input).toHaveValue('')
    await userEvent.type(input, 'sesame{Enter}')
    await waitFor(() => expect(screen.getAllByText(/8 transactions added/)).toHaveLength(2))
  })

  it('asks on whatever page the person is', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show(<Elsewhere />)
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), 'sesame{Enter}')
    expect(await screen.findByText('oct.pdf:sorting')).toBeInTheDocument()
  })

  it('does not take over what the person is typing, and comes up once they stop', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show(<><Elsewhere /><input aria-label="Search" /></>)
    const search = screen.getByLabelText('Search')
    await userEvent.type(search, 'cof')
    choose('oct.pdf')
    expect(await screen.findByText('oct.pdf:locked')).toBeInTheDocument()
    await userEvent.type(search, 'fee with the team{Enter}', { delay: 60 })
    expect(search).toHaveValue('coffee with the team')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(await field('oct.pdf')).toHaveFocus()
    expect(passwordsFor('oct.pdf')).toEqual([null])
  })

  it('comes at once when asked for from the row, whatever was typed just before', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), '{Escape}')
    await gone()
    screen.getByRole('button', { name: 'Enter the password for oct.pdf' }).focus()
    await userEvent.keyboard('{Enter}')
    expect(screen.getByLabelText('Password for oct.pdf')).toHaveFocus()
  })

  it('asks again when the Add page is opened, and not before', async () => {
    locks = { 'oct.pdf': 'sesame' }
    const at = page => <AddQueueProvider><HashRouter>{page}</HashRouter></AddQueueProvider>
    const { rerender } = render(at(<Elsewhere />))
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), '{Escape}')
    await gone()
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 1200)) })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    rerender(at(<AddStatements />))
    expect(await field('oct.pdf')).toBeInTheDocument()
  })

  it('leaves the way on open for what went in, with a locked file set aside', async () => {
    locks = { 'oct.pdf': 'sesame' }
    pollJob.mockResolvedValue({ ai_active: true, llm_error: null })
    mockApi.get.mockImplementation(async path => (path === '/statements' ? [{ id: 's-nov.pdf', txn_count: 8, sorted_count: 6 }] : []))
    show()
    choose('oct.pdf', 'nov.pdf')
    await userEvent.type(await field('oct.pdf'), '{Escape}')
    await gone()
    expect(await screen.findByRole('button', { name: 'See the month' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Check them' })).toBeInTheDocument()
    expect(screen.getByText('oct.pdf')).toBeInTheDocument()
  })

  it('waits for an open dialog to close', async () => {
    locks = { 'oct.pdf': 'sesame' }
    const other = open => (
      <AddQueueProvider><HashRouter><Elsewhere /><ConfirmDialog open={open} title="Close October?" /></HashRouter></AddQueueProvider>
    )
    const { rerender } = render(other(true))
    choose('oct.pdf')
    expect(await screen.findByText('oct.pdf:locked')).toBeInTheDocument()
    await act(async () => {})
    expect(screen.getAllByRole('dialog', { hidden: true })).toHaveLength(1)
    expect(screen.getByRole('dialog')).toHaveAccessibleName('Close October?')
    rerender(other(false))
    expect(await field('oct.pdf')).toHaveFocus()
  })

  it('asks before the tab closes while a locked file waits, and not after', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    await field('oct.pdf')
    const closing = () => {
      const event = new Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    }
    expect(closing()).toBe(true)
    await userEvent.click(screen.getByRole('button', { name: 'Leave it out' }))
    await gone()
    expect(closing()).toBe(false)
  })

  it('would ask again after another question, which no PDF has today, and keep the answer to it', async () => {
    locks = { 'oct.pdf': 'sesame' }
    asks = { 'oct.pdf': { needs: ['overlap'], detail: 'This file covers days Savings already has.', overlap: {}, account_id: 'a1', accounts: [] } }
    show()
    choose('oct.pdf')
    await userEvent.type(await field('oct.pdf'), 'sesame{Enter}')
    fireEvent.click(await screen.findByRole('button', { name: 'Add it anyway' }))
    await userEvent.type(await field('oct.pdf'), 'sesame{Enter}')
    expect(await screen.findByText(/8 transactions added/)).toBeInTheDocument()
    expect(sent.map(s => [s.password, s.overlap])).toEqual([[null, null], ['sesame', null], [null, 'true'], ['sesame', 'true']])
  })

  it('a connection lost on the way is a failure to try again, which asks anew', async () => {
    locks = { 'oct.pdf': 'sesame' }
    show()
    choose('oct.pdf')
    const input = await field('oct.pdf')
    mockApi.upload.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await userEvent.type(input, 'sesame{Enter}')
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }))
    await field('oct.pdf')
    expect(passwordsFor('oct.pdf')).toEqual([null, null])
  })
})
