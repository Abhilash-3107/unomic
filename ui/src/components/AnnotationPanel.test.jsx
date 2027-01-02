import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor, act, within, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toastSpy } = vi.hoisted(() => ({
  mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() },
  toastSpy: vi.fn(),
}))
vi.mock('../lib/api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {},
}))
// Spy toast: lets us assert messages without the real provider's auto-dismiss
// setTimeout firing after the test (which trips React's act() warning).
vi.mock('../contexts/ToastContext.jsx', () => ({
  ToastProvider: ({ children }) => children,
  useToast: () => toastSpy,
}))

import { ToastProvider } from '../contexts/ToastContext.jsx'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import { DevModeOn } from '../test/devMode.jsx'
import { MonthStatesProvider } from '../contexts/MonthStatesContext.jsx'
import AnnotationPanel from './AnnotationPanel.jsx'

const CATEGORIES = [
  { id: 1, name: 'Food', parent_id: null },
  { id: 2, name: 'Transport', parent_id: null },
]

const TXN = {
  id: 100,
  txn_date: '2026-01-01',
  amount: 250,
  debit_credit: 'debit',
  raw_description: 'SWIGGY ORDER 8842',
  counterparty_key: 'SWIGGY',
  payee: 'Swiggy',
  payee_all: 'Swiggy',
  payee_name: null,
  display_name: null,
  note: 'dinner',
  channel: 'UPI',
}

beforeEach(() => {
  vi.clearAllMocks()
  mockApi.get.mockImplementation(path => {
    if (path === '/categories') return Promise.resolve(CATEGORIES)
    if (path.startsWith('/groups/for-transaction')) return Promise.resolve([])
    return Promise.resolve(null)
  })
  mockApi.post.mockResolvedValue({ id: 999 })
  mockApi.patch.mockResolvedValue({})
})

// Everything but the payee, amount and category waits under "More".
const openMore = () => fireEvent.click(screen.getByRole('button', { name: /^More/ }))

function renderPanel({ devMode = true, ...props } = {}) {
  const panel = (
    <PrivacyProvider>
      <ToastProvider>
        <AnnotationPanel txn={TXN} onClose={() => {}} onSaved={() => {}} {...props} />
      </ToastProvider>
    </PrivacyProvider>
  )
  return render(devMode ? <DevModeOn>{panel}</DevModeOn> : panel)
}

describe('AnnotationPanel', () => {
  it('refuses to save without a category', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })

    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(toastSpy).toHaveBeenCalledWith('Category is required', 'error')
    expect(mockApi.post).not.toHaveBeenCalled()
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('creates a manual annotation for an unannotated transaction', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })

    // Wait for the category options to load, then pick one.
    await screen.findByRole('option', { name: 'Food' })
    const [categorySelect] = screen.getAllByRole('combobox')
    await user.selectOptions(categorySelect, 'Food')

    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() =>
      expect(mockApi.post).toHaveBeenCalledWith(
        '/annotations',
        expect.objectContaining({
          category: 'Food',
          transaction_id: 100,
          source: 'manual',
          confidence: 1.0,
        })
      )
    )
    expect(mockApi.patch).not.toHaveBeenCalled()
  })

  it('patches an existing annotation instead of creating one', async () => {
    const user = userEvent.setup()
    renderPanel({
      annotation: { id: 5, category: 'Food', subcategory: '', merchant: 'Swiggy', tags: [], source: 'llm', confidence: 0.5 },
    })

    await user.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() =>
      expect(mockApi.patch).toHaveBeenCalledWith('/annotations/5', expect.objectContaining({ category: 'Food' }))
    )
    expect(mockApi.post).not.toHaveBeenCalledWith('/annotations', expect.anything())
  })

  it('has no merchant field: Rename is the only naming control, and a save leaves the machine merchant alone', async () => {
    const user = userEvent.setup()
    renderPanel({
      annotation: { id: 5, category: 'Food', subcategory: '', merchant: 'Swiggy', tags: ['x'], source: 'llm', confidence: 0.5 },
    })
    expect(screen.queryByPlaceholderText('e.g. Swiggy')).not.toBeInTheDocument()
    expect(screen.queryByText('Merchant')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Update' }))

    await waitFor(() => expect(mockApi.patch).toHaveBeenCalled())
    expect(mockApi.patch.mock.calls[0][1]).not.toHaveProperty('merchant')
    expect(mockApi.patch.mock.calls[0][1]).not.toHaveProperty('tags')
  })

  describe('sends only what was changed', () => {
    const ANSWERED = { id: 5, category: 'Food', subcategory: null, tags: ['home'], source: 'manual' }
    async function update(annotation, change) {
      const user = userEvent.setup()
      const onClose = vi.fn()
      renderPanel({ annotation, onClose })
      await screen.findByRole('option', { name: 'Food' })
      await change(user)
      await user.click(screen.getByRole('button', { name: 'Update' }))
      await waitFor(() => expect(onClose).toHaveBeenCalled())
      return mockApi.patch.mock.calls.map(c => c[1])
    }
    const pick = name => user => user.selectOptions(screen.getAllByRole('combobox')[0], name)
    const tag = async user => { openMore(); await user.type(screen.getByLabelText('Tags'), 'trip{Enter}') }

    it('a category, without the tags', async () => {
      expect(await update(ANSWERED, pick('Transport'))).toEqual([{ category: 'Transport', subcategory: null }])
    })

    it('tags, without the category, and says so', async () => {
      expect(await update(ANSWERED, tag)).toEqual([{ tags: ['home', 'trip'] }])
      expect(toastSpy.mock.calls.map(c => c[0])).toEqual(['Tags saved for Swiggy'])
    })

    it('nothing, when nothing was changed in an answer', async () => {
      expect(await update(ANSWERED, () => {})).toEqual([])
      expect(toastSpy).not.toHaveBeenCalled()
    })

    // Update on a label the person did not give is their yes to it.
    it('the category a person agrees to, when it was not theirs yet', async () => {
      expect(await update({ ...ANSWERED, source: 'llm' }, () => {})).toEqual([{ category: 'Food', subcategory: null }])
    })
  })
})

describe('AnnotationPanel naming', () => {
  const RENAMED = { ...TXN, payee: 'Rent', payee_name: 'Rent' }

  it('leads with the payee and keeps the bank line under its own label', async () => {
    renderPanel({ annotation: null })
    await act(async () => {}) // the groups section loads its own list
    expect(screen.getByRole('heading', { name: 'Swiggy' })).toBeInTheDocument()
    expect(screen.getByText('As printed on the statement')).toBeInTheDocument()
    expect(screen.getByText('SWIGGY ORDER 8842')).toBeInTheDocument()
    expect(screen.getByText('dinner')).toBeInTheDocument()
  })

  it('renames every payment to the payee', async () => {
    const user = userEvent.setup()
    const onRenamed = vi.fn()
    mockApi.put = vi.fn().mockResolvedValue({ ...RENAMED, change_id: 'c1' })
    renderPanel({ annotation: null, onRenamed })

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Name' })
    expect(input).toHaveValue('Swiggy')
    await user.clear(input)
    await user.type(input, 'Rent')
    expect(screen.getByRole('radio', { name: 'Every transaction with Swiggy' })).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/payee-name', { name: 'Rent' })
    expect(onRenamed).toHaveBeenCalledWith(expect.objectContaining(RENAMED), 'payee')
    expect(toastSpy.mock.calls.at(-1)[0]).toBe('Renamed Swiggy to Rent')
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
  })

  it('renames just this payment', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue({ ...TXN, payee: 'Deposit', display_name: 'Deposit' })
    renderPanel({ annotation: null })

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.click(screen.getByRole('radio', { name: 'Just this transaction' }))
    const input = screen.getByRole('textbox', { name: 'Name' })
    await user.clear(input)
    await user.type(input, 'Deposit')
    await user.click(screen.getByRole('button', { name: 'Save name' }))

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/name', { name: 'Deposit' })
  })

  it('offers only this payment when the line has no payee to rename', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null, txn: { ...TXN, counterparty_key: null, payee_all: null, payee: 'ATM WITHDRAWAL' } })
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.queryByRole('radio', { name: /Every payment/ })).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'Just this transaction' })).toBeChecked()
  })

  it('says the note is the user\'s own for money out and just a note for money in', async () => {
    const { unmount } = renderPanel({ annotation: null })
    await act(async () => {})
    expect(screen.getByText('Your note')).toBeInTheDocument()
    unmount()
    renderPanel({ annotation: null, txn: { ...TXN, debit_credit: 'credit' } })
    await act(async () => {})
    expect(screen.queryByText('Your note')).not.toBeInTheDocument()
    expect(screen.getByText('Note')).toBeInTheDocument()
  })

  it('says when this payment keeps its own name under a payee rename, and clears just that name', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(TXN)
    renderPanel({ annotation: null, txn: { ...TXN, payee: 'Deposit', display_name: 'Deposit' } })

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.queryByText(/keeps its own name/)).not.toBeInTheDocument() // the payment scope is the default
    await user.click(screen.getByRole('radio', { name: 'Every transaction with Swiggy' }))
    expect(screen.getByText('This transaction keeps its own name, Deposit')).toBeInTheDocument()
    // The name field offers the payee's name, not this payment's own.
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Swiggy')

    await user.click(screen.getByRole('button', { name: 'Clear name' }))
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/name', { name: null })
  })

  it('does not mention an own name that is not there', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.queryByText(/keeps its own name/)).not.toBeInTheDocument()
  })

  it('puts focus back on Rename when the form closes', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(TXN)
    renderPanel({ annotation: null })

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.click(screen.getAllByRole('button', { name: 'Cancel' })[0]) // the form's, before the panel footer's
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus())
  })

  it('clears a name so the next level down shows again', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(TXN)
    renderPanel({ annotation: null, txn: RENAMED })

    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.click(screen.getByRole('button', { name: 'Clear name' }))

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/payee-name', { name: null })
  })

  it('refuses an empty name instead of clearing by accident', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn()
    renderPanel({ annotation: null })
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.clear(screen.getByRole('textbox', { name: 'Name' }))
    expect(screen.getByRole('button', { name: 'Save name' })).toBeDisabled()
  })

  it('says so when the rename fails', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockRejectedValue(new Error('boom'))
    renderPanel({ annotation: null })
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), 'x')
    await user.click(screen.getByRole('button', { name: 'Save name' }))
    expect(toastSpy).toHaveBeenCalledWith("Couldn't rename. Unomic isn't answering.", 'error')
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeInTheDocument()
  })
})

describe('AnnotationPanel note', () => {
  const NOTED = { ...TXN, note: 'team dinner', note_is_yours: true }
  const NO_NOTE = { ...TXN, note: null, channel: 'NEFT' }

  it('offers Add a note when the payment has none, and Edit note when it has one', async () => {
    const { unmount } = renderPanel({ annotation: null, txn: NO_NOTE })
    openMore()
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Add a note' })).toBeInTheDocument()
    unmount()
    renderPanel({ annotation: null })
    openMore()
    await act(async () => {})
    expect(screen.getByRole('button', { name: 'Edit note' })).toBeInTheDocument()
  })

  it('adds a note and hands the updated payment back', async () => {
    const user = userEvent.setup()
    const onNoted = vi.fn()
    mockApi.put = vi.fn().mockResolvedValue(NOTED)
    renderPanel({ annotation: null, txn: NO_NOTE, onNoted })
    openMore()

    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    const input = screen.getByRole('textbox', { name: 'Your note' })
    expect(input).toHaveValue('')
    await user.type(input, '  team dinner ')
    await user.click(screen.getByRole('button', { name: 'Save note' }))

    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: 'team dinner' })
    expect(onNoted).toHaveBeenCalledWith(NOTED)
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
  })

  it('saves with Enter', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(NOTED)
    renderPanel({ annotation: null, txn: NO_NOTE })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), 'team dinner{Enter}')
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: 'team dinner' })
  })

  it('starts from the note the row shows, so the UPI note is the first draft', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(NOTED)
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    const input = screen.getByRole('textbox', { name: 'Your note' })
    expect(input).toHaveValue('dinner')
    await user.clear(input)
    await user.type(input, 'team dinner')
    await user.click(screen.getByRole('button', { name: 'Save note' }))
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: 'team dinner' })
  })

  it('saving the draft unchanged closes the form and writes nothing', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.click(screen.getByRole('button', { name: 'Save note' }))
    expect(mockApi.put).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
  })

  it('Escape cancels the form without saving and without closing the panel', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    mockApi.put = vi.fn()
    renderPanel({ annotation: null, txn: NOTED, onClose })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), ' more')
    await user.keyboard('{Escape}')
    expect(mockApi.put).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
    expect(screen.getByText('team dinner')).toBeInTheDocument()
  })

  it('emptying the field and saving clears the note', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(TXN)
    renderPanel({ annotation: null, txn: NOTED })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.clear(screen.getByRole('textbox', { name: 'Your note' }))
    await user.click(screen.getByRole('button', { name: 'Save note' }))
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: null })
  })

  it('emptying a UPI note that is not yours writes nothing, since it would change nothing', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.clear(screen.getByRole('textbox', { name: 'Your note' }))
    await user.click(screen.getByRole('button', { name: 'Save note' }))
    expect(mockApi.put).not.toHaveBeenCalled()
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
  })

  it('counts a note in characters like the API, so emoji fit up to 500', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null, txn: NO_NOTE })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    const input = screen.getByRole('textbox', { name: 'Your note' })
    const grin = '\u{1F600}'
    fireEvent.change(input, { target: { value: grin.repeat(500) } })
    expect(Array.from(input.value)).toHaveLength(500)
    fireEvent.change(input, { target: { value: grin.repeat(501) } })
    expect(Array.from(input.value)).toHaveLength(500)
  })

  it('counts a name in characters too, so 80 emoji fit and the 81st does not', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Name' })
    const grin = '\u{1F600}'
    fireEvent.change(input, { target: { value: grin.repeat(80) } })
    expect(Array.from(input.value)).toHaveLength(80)
    fireEvent.change(input, { target: { value: grin.repeat(81) } })
    expect(Array.from(input.value)).toHaveLength(80)
  })

  it('keeps a long unbroken note from splitting its label', async () => {
    renderPanel({ annotation: null, txn: { ...TXN, note: 'x'.repeat(500), note_is_yours: true } })
    openMore()
    await act(async () => {})
    expect(screen.getByText('Your note')).toHaveClass('whitespace-nowrap')
  })

  it('has a Clear note button only for a note the user wrote', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(TXN)
    const { unmount } = renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    expect(screen.queryByRole('button', { name: 'Clear note' })).not.toBeInTheDocument()
    unmount()

    renderPanel({ annotation: null, txn: NOTED })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.click(screen.getByRole('button', { name: 'Clear note' }))
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: null })
  })

  it('calls the user\'s note Your note, for money in as well', async () => {
    renderPanel({ annotation: null, txn: { ...NOTED, debit_credit: 'credit' } })
    openMore()
    await act(async () => {})
    expect(screen.getByText('Your note')).toBeInTheDocument()
  })

  it('puts focus back on the note button when the form closes', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue(NOTED)
    renderPanel({ annotation: null, txn: NO_NOTE })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Add a note' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), 'x{Enter}')
    await waitFor(() => expect(screen.getByRole('button', { name: /note/ })).toHaveFocus())
  })

  it('opening one form closes the other', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Your note' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
  })

  it('says so when saving the note fails and keeps what was typed', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockRejectedValue(new Error('boom'))
    renderPanel({ annotation: null, txn: NO_NOTE })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Add a note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), 'x{Enter}')
    expect(toastSpy).toHaveBeenCalledWith("Couldn't save the note. Unomic isn't answering.", 'error')
    expect(screen.getByRole('textbox', { name: 'Your note' })).toHaveValue('x')
  })
})

describe('AnnotationPanel switching payments', () => {
  const OTHER = { ...TXN, id: 200, payee: 'Zomato', payee_all: 'Zomato', counterparty_key: 'ZOMATO', note: 'pizza night' }

  function renderSwitchable() {
    const wrap = txn => (
      <PrivacyProvider>
        <ToastProvider>
          <AnnotationPanel txn={txn} annotation={null} onClose={() => {}} onSaved={() => {}} />
        </ToastProvider>
      </PrivacyProvider>
    )
    const view = render(wrap(TXN))
    return { switchTo: txn => view.rerender(wrap(txn)) }
  }

  it('drops a note being typed when the panel moves to another payment', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue({})
    const { switchTo } = renderSwitchable()
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), ' MEANT FOR SWIGGY')

    switchTo(OTHER)
    await act(async () => {})
    openMore()

    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Zomato' })).toBeInTheDocument()
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('drops a name being typed when the panel moves to another payment', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue({})
    const { switchTo } = renderSwitchable()
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), ' MEANT FOR SWIGGY')

    switchTo(OTHER)
    await act(async () => {})
    openMore()

    expect(screen.queryByRole('textbox', { name: 'Name' })).not.toBeInTheDocument()
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('a note opened on the new payment starts from that payment, not the last one', async () => {
    const user = userEvent.setup()
    const { switchTo } = renderSwitchable()
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), ' extra')
    switchTo(OTHER)
    await act(async () => {})
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    expect(screen.getByRole('textbox', { name: 'Your note' })).toHaveValue('pizza night')
  })
})

describe('AnnotationPanel focus between forms', () => {
  it('moves focus into the note field when Edit note replaces an open rename form', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    expect(screen.getByRole('textbox', { name: 'Your note' })).toHaveFocus()
  })

  it('moves focus into the name field when Rename replaces an open note form', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    expect(screen.getByRole('textbox', { name: 'Your note' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
  })

  it('still returns focus to Rename on cancel and to the note button on cancel', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.click(within(screen.getByRole('textbox', { name: 'Your note' }).closest('form')).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', { name: 'Edit note' })).toHaveFocus()
  })

  it('returns focus to Rename after a rename is saved', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockResolvedValue({ ...TXN, payee: 'Swiggy Instamart' })
    renderPanel({ annotation: null })
    openMore()
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.type(screen.getByRole('textbox', { name: 'Name' }), ' Instamart{Enter}')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus())
  })
})

describe('AnnotationPanel payment waiting on a pair', () => {
  const settled = () => waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
  const ANN = { id: 'a1', category: 'Investments', subcategory: 'Mutual Funds', source: 'llm', confidence: 0.97, tags: [] }

  it('says it has no category and what the guess was', async () => {
    renderPanel({ txn: { ...TXN, waiting_on_pair: true }, annotation: ANN })
    await settled()
    expect(screen.getByText(/No category - maybe a move between your accounts\./)).toBeInTheDocument()
    expect(screen.getByText(/The guess was Investments › Mutual Funds\./)).toBeInTheDocument()
  })

  it('shows it with no category, with no source or confidence of the guess', async () => {
    renderPanel({ txn: { ...TXN, waiting_on_pair: true }, annotation: ANN })
    await settled()
    expect(screen.queryByText('no category')).not.toBeInTheDocument()
    expect(screen.queryByText('llm')).not.toBeInTheDocument()
    expect(screen.queryByText('97%')).not.toBeInTheDocument()
  })

  it('says the server\'s reason for the wait, and that Check takes a yes', async () => {
    renderPanel({ txn: { ...TXN, waiting_on_pair: true, waiting_reason: 'This looks like your own name' }, annotation: ANN })
    await settled()
    const notice = screen.getByText('This looks like your own name.').closest('p')
    expect(notice).toHaveTextContent('It is in Check, where you can say yes, or pick a category here.')
    expect(notice).not.toHaveTextContent(/pair/i)
  })

  it('speaks of a pair when no reason is given', async () => {
    renderPanel({ txn: { ...TXN, waiting_on_pair: true, waiting_reason: null }, annotation: ANN })
    await settled()
    expect(screen.getByText(/No category - maybe a move between your accounts\./).closest('p'))
      .toHaveTextContent('It is in Check, where you can pair it with the other transaction, or pick a category here.')
  })

  it('says nothing on a payment that is not waiting', async () => {
    renderPanel({ txn: { ...TXN, waiting_on_pair: false }, annotation: ANN })
    await settled()
    expect(screen.queryByText(/No category/)).not.toBeInTheDocument()
  })
})

describe('AnnotationPanel paired transfer', () => {
  const PAIRED = {
    ...TXN, payee: 'To Own Sbi Savings', note: null,
    transfer: { transaction_id: 'p2', direction: 'to', account_label: 'SBI savings', txn_date: '2026-10-28', text: 'Moved to SBI savings' },
  }
  const PAIR_ANN = { id: 'a1', category: 'Self Transfers', subcategory: 'Self Transfer', source: 'pair', confidence: 1, tags: [] }

  // The panel loads its groups after it opens; let that settle so nothing updates after the test.
  const settled = () => waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())

  it('says what it is paired with and that it is not counted', async () => {
    renderPanel({ txn: PAIRED, annotation: PAIR_ANN, onUnpair: vi.fn() })
    openMore()
    await settled()
    expect(screen.getByText(/Moved to SBI savings\./)).toBeInTheDocument()
    expect(screen.getByText(/Paired with the transaction on 28 Oct in SBI savings\. Not counted as spending or income\./)).toBeInTheDocument()
    expect(screen.getByText('paired')).toBeInTheDocument()
  })

  it('shows no line on a payment that is not paired', async () => {
    renderPanel({ annotation: null })
    openMore()
    await settled()
    expect(screen.queryByRole('button', { name: 'Unpair' })).not.toBeInTheDocument()
    expect(screen.queryByText(/Paired with/)).not.toBeInTheDocument()
  })

  it('Unpair hands the payment to the page and keeps focus inside the panel', async () => {
    const user = userEvent.setup()
    const onUnpair = vi.fn().mockResolvedValue(undefined)
    renderPanel({ txn: PAIRED, annotation: PAIR_ANN, onUnpair })
    openMore()
    await settled()
    await user.click(screen.getByRole('button', { name: 'Unpair' }))
    expect(onUnpair).toHaveBeenCalledWith(PAIRED)
    // The line goes with the pair, so focus goes to something that stays in sight.
    await waitFor(() => expect(screen.getByRole('button', { name: /^More/ })).toHaveFocus())
  })

  it('is off while the unpair is in flight', async () => {
    const user = userEvent.setup()
    let finish
    const onUnpair = vi.fn(() => new Promise(resolve => { finish = resolve }))
    renderPanel({ txn: PAIRED, annotation: PAIR_ANN, onUnpair })
    openMore()
    await settled()
    await user.click(screen.getByRole('button', { name: 'Unpair' }))
    expect(screen.getByRole('button', { name: 'Unpair' })).toBeDisabled()
    await act(async () => finish())
    expect(screen.getByRole('button', { name: 'Unpair' })).not.toBeDisabled()
  })
})

describe('AnnotationPanel as a drawer', () => {
  it('is a dialog named by what it is for, and Close and Escape both close it', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderPanel({ annotation: null, onClose })
    await act(async () => {})
    expect(screen.getByRole('dialog', { name: 'Categorise this transaction' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('names the button that takes a payment out of a group after the group', async () => {
    const user = userEvent.setup()
    mockApi.get.mockImplementation(path => {
      if (path === '/categories') return Promise.resolve(CATEGORIES)
      if (path.startsWith('/groups/for-transaction')) return Promise.resolve([{ id: 7, name: 'Goa trip' }])
      return Promise.resolve(null)
    })
    mockApi.delete.mockResolvedValue({})
    renderPanel({ annotation: null })
    openMore()
    await user.click(await screen.findByRole('button', { name: 'Remove from Goa trip' }))
    expect(mockApi.delete).toHaveBeenCalledWith('/groups/7/members/100')
  })

  it('says how a guess was reached with a source and a confidence bar, for a guess only', async () => {
    renderPanel({ annotation: { id: 5, category: 'Food', subcategory: '', tags: [], source: 'llm', confidence: 0.5 } })
    await act(async () => {})
    expect(screen.getByText('guess')).toBeInTheDocument()
    expect(screen.getByText('50%')).toBeInTheDocument()
  })

  it('names no source and shows no confidence with dev mode off', async () => {
    renderPanel({ devMode: false, annotation: { id: 5, category: 'Food', subcategory: '', tags: [], source: 'llm', confidence: 0.5 } })
    await act(async () => {})
    expect(screen.queryByText('guess')).not.toBeInTheDocument()
    expect(screen.queryByText('50%')).not.toBeInTheDocument()
  })
})

describe('a payment in a closed month', () => {
  async function renderIn(state, { txn = TXN, groups = [] } = {}) {
    mockApi.get.mockImplementation(path => {
      if (path === '/categories') return Promise.resolve(CATEGORIES)
      if (path === '/months') return Promise.resolve({ current: '2026-02', months: [{ month: '2026-01', state }] })
      if (path.startsWith('/groups/for-transaction')) return Promise.resolve(groups)
      return Promise.resolve(null)
    })
    render(
      <PrivacyProvider>
        <MonthStatesProvider>
          <AnnotationPanel txn={txn} annotation={{ id: 'a1', category: 'Food', subcategory: null, source: 'manual' }} onClose={() => {}} onSaved={() => {}} />
        </MonthStatesProvider>
      </PrivacyProvider>,
    )
    await screen.findByText('Edit this transaction')
    openMore()
  }

  it('says the month is closed, locks the category, tags and Update, and keeps the name and note', async () => {
    await renderIn('closed')
    expect(await screen.findByText('January is closed. Reopen it to change this.')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Category' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Update' })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Rename|Name/i })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Edit note' })).toBeEnabled()
  })

  it('locks Unpair and the group changes on a paired transfer, and leaves the groups readable', async () => {
    const paired = { ...TXN, transfer: { transaction_id: 'p2', direction: 'to', account_label: 'SBI savings', txn_date: '2026-01-28', text: 'Moved to SBI savings' } }
    await renderIn('closed', { txn: paired, groups: [{ id: 'g1', name: 'Goa trip' }] })
    expect(await screen.findByRole('button', { name: 'Unpair' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Unpair' })).toHaveAccessibleDescription(/January is closed/)
    expect(await screen.findByText('Goa trip')).toBeVisible()
    expect(screen.getByRole('button', { name: 'Remove from Goa trip' })).toBeDisabled()
    expect(screen.getByRole('textbox', { name: 'Add to group' })).toBeDisabled()
  })

  it('leaves everything as it was in an open month', async () => {
    await renderIn('open')
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Category' })).toBeEnabled())
    expect(screen.queryByText(/is closed/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Update' })).toBeEnabled()
  })
})

describe('AnnotationPanel for a best guess', () => {
  const guessTxn = { ...TXN, guess: true }
  const guessed = { id: 7, category: 'Food', subcategory: null, tags: [], confidence: 0.4, source: 'llm' }
  const offered = (extra) => mockApi.get.mockImplementation(path => (
    path === '/categories' ? Promise.resolve(CATEGORIES)
      : path === '/annotations/review-queue' ? Promise.resolve([{ transaction_id: 100, suggestions: [{ category: 'Food', subcategory: null, ...extra }] }])
        : Promise.resolve([])
  ))

  it('says it is a guess and why, and confirms it with one button', async () => {
    offered({ reason: 'A weak guess', why: 'You categorised Swiggy as Food before' })
    const onConfirm = vi.fn().mockResolvedValue()
    renderPanel({ txn: guessTxn, annotation: guessed, onConfirm, devMode: false })
    expect(screen.getByText('Best guess, not confirmed yet')).toBeInTheDocument()
    expect(await screen.findByText('You categorised Swiggy as Food before')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: "Yes, that's right" }))
    expect(onConfirm).toHaveBeenCalledWith(guessTxn, guessed, undefined)
    expect(mockApi.patch).not.toHaveBeenCalled()
    await act(async () => {})
  })

  it('leaves out a reason that only says it is a guess', async () => {
    offered({ reason: 'A weak guess' })
    renderPanel({ txn: guessTxn, annotation: guessed, onConfirm: vi.fn(), devMode: false })
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/annotations/review-queue'))
    await act(async () => {})
    expect(screen.queryByText('A weak guess')).not.toBeInTheDocument()
  })

  it('says nothing of a guess for a confirmed category', async () => {
    renderPanel({ txn: TXN, annotation: { ...guessed, source: 'manual' }, onConfirm: vi.fn(), devMode: false })
    expect(screen.queryByText(/Best guess/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Update' })).toBeInTheDocument()
    await act(async () => {})
  })
})

describe('the form, when the label is read again', () => {
  const annotation = { id: 7, category: 'Food', subcategory: null, tags: [] }
  const panel = read => (
    <PrivacyProvider>
      <ToastProvider>
        <AnnotationPanel txn={TXN} annotation={read} onClose={() => {}} onSaved={() => {}} />
      </ToastProvider>
    </PrivacyProvider>
  )

  it('keeps what is not saved yet when the label itself is as it was, and follows it when it changed', async () => {
    const { rerender } = render(panel(annotation))
    const tags = await screen.findByLabelText('Tags')
    fireEvent.change(tags, { target: { value: 'trip' } })
    fireEvent.keyDown(tags, { key: 'Enter' })
    expect(screen.getByText('trip')).toBeInTheDocument()
    // Undoing a note reads the transaction and its label again.
    rerender(panel({ ...annotation }))
    expect(screen.getByText('trip')).toBeInTheDocument()
    // Tags changed elsewhere are taken in beside the ones added here.
    rerender(panel({ ...annotation, tags: ['home'] }))
    expect(screen.getByText('home')).toBeInTheDocument()
    expect(screen.getByText('trip')).toBeInTheDocument()
    expect(screen.queryByText(/Changed elsewhere/)).toBeNull()
  })

  const category = () => screen.getAllByRole('combobox')[0]

  it('follows an answer given elsewhere when nothing was changed here, without a word', async () => {
    const { rerender } = render(panel(annotation))
    await screen.findByRole('option', { name: 'Transport' })
    rerender(panel({ ...annotation, category: 'Transport' }))
    expect(category()).toHaveValue('Transport')
    expect(screen.queryByText(/Changed elsewhere/)).toBeNull()
  })

  it('keeps a category picked here over one given elsewhere, and says which that was', async () => {
    const { rerender } = render(panel({ ...annotation, category: 'Transport' }))
    await screen.findByRole('option', { name: 'Food' })
    fireEvent.change(category(), { target: { value: 'Food' } })
    rerender(panel({ ...annotation, category: 'Travel' }))
    expect(category()).toHaveValue('Food')
    expect(screen.getByRole('status')).toHaveTextContent('Changed elsewhere to Travel.')
  })

  it('a tag added here goes onto the category given elsewhere, and only the tag is sent', async () => {
    const { rerender } = render(panel(annotation))
    const tags = await screen.findByLabelText('Tags')
    fireEvent.change(tags, { target: { value: 'trip' } })
    fireEvent.keyDown(tags, { key: 'Enter' })
    rerender(panel({ ...annotation, category: 'Transport' }))
    expect(category()).toHaveValue('Transport')
    expect(screen.getByRole('status')).toHaveTextContent('Changed elsewhere to Transport.')
    fireEvent.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/annotations/7', { tags: ['trip'] }))
    await act(async () => {})
  })
})

describe('AnnotationPanel More section', () => {
  const ANN = { id: 5, category: 'Food', subcategory: null, tags: [], source: 'manual' }
  const more = () => screen.getByRole('button', { name: /^More/ })
  const settle = () => act(async () => {})
  const withGroups = groups => mockApi.get.mockImplementation(path => {
    if (path === '/categories') return Promise.resolve(CATEGORIES)
    if (path.startsWith('/groups/for-transaction')) return Promise.resolve(groups)
    return Promise.resolve(null)
  })

  it('is closed at first, with the category outside it and everything else inside', async () => {
    const user = userEvent.setup()
    renderPanel({ txn: { ...TXN, account_label: 'SBI savings', running_balance: 900 }, annotation: ANN })
    await settle()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('combobox', { name: 'Category' })).toBeVisible()
    expect(screen.getByRole('combobox', { name: 'Subcategory' })).toBeVisible()
    const inside = () => [
      screen.getByText('dinner'), screen.getByLabelText('Tags'), screen.getByLabelText('Add to group'),
      screen.getByText('SBI savings'), screen.getByText('UPI'), screen.getByText('Balance after this'),
      screen.getByText('SWIGGY ORDER 8842'),
    ]
    inside().forEach(el => expect(el).not.toBeVisible())
    await user.click(more())
    expect(more()).toHaveAttribute('aria-expanded', 'true')
    inside().forEach(el => expect(el).toBeVisible())
  })

  it('opens and closes from the keyboard and names the region it controls', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: ANN })
    await settle()
    const region = document.getElementById(more().getAttribute('aria-controls'))
    expect(region).not.toBeVisible()
    more().focus()
    await user.keyboard('{Enter}')
    expect(region).toBeVisible()
    await user.keyboard(' ')
    expect(region).not.toBeVisible()
    expect(more()).toHaveFocus()
  })

  it('says nothing of what it holds when the user wrote nothing', async () => {
    renderPanel({ txn: { ...TXN, note: null }, annotation: ANN })
    await settle()
    expect(more()).toHaveAccessibleName('More')
  })

  it('does not count the sender\'s note on money in as the user\'s', async () => {
    renderPanel({ txn: { ...TXN, debit_credit: 'credit' }, annotation: ANN })
    await settle()
    expect(more()).toHaveAccessibleName('More')
  })

  it('says it holds a note, tags and groups', async () => {
    withGroups([{ id: 7, name: 'Goa trip' }])
    renderPanel({ annotation: { ...ANN, tags: ['a', 'b'] } })
    await settle()
    expect(more()).toHaveAccessibleName('More Note, 2 tags, 1 group')
  })

  it('says a paired transfer is in there', async () => {
    const transfer = { transaction_id: 'p2', account_label: 'SBI savings', txn_date: '2026-01-02', text: 'Moved to SBI savings' }
    renderPanel({ txn: { ...TXN, note: null, transfer }, annotation: ANN })
    await settle()
    expect(more()).toHaveAccessibleName('More Paired transfer')
  })

  it('keeps unsaved tags, note and group search while closed, and says the note is not saved', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn()
    renderPanel({ annotation: ANN })
    await settle()
    await user.click(more())
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.type(screen.getByRole('textbox', { name: 'Your note' }), ' with friends')
    await user.type(screen.getByLabelText('Tags'), 'trip{Enter}half')
    await user.type(screen.getByLabelText('Add to group'), 'Goa')
    await user.click(more())
    expect(more()).toHaveAccessibleName('More Unsaved note, 2 tags')
    // Renaming from above must not throw away the note waiting underneath, nor
    // may Escape in the name field.
    await user.click(screen.getByRole('button', { name: 'Rename' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Rename' })).toHaveFocus()
    await user.click(more())
    expect(screen.getByRole('textbox', { name: 'Your note' })).toHaveValue('dinner with friends')
    expect(screen.getByText('trip')).toBeVisible()
    expect(screen.getByLabelText('Tags')).toHaveValue('half')
    expect(screen.getByLabelText('Add to group')).toHaveValue('Goa')
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('keeps a closed month in sight', async () => {
    mockApi.get.mockImplementation(path => {
      if (path === '/categories') return Promise.resolve(CATEGORIES)
      if (path === '/months') return Promise.resolve({ current: '2026-02', months: [{ month: '2026-01', state: 'closed' }] })
      return Promise.resolve([])
    })
    render(
      <PrivacyProvider><MonthStatesProvider><ToastProvider>
        <AnnotationPanel txn={TXN} annotation={ANN} onClose={() => {}} />
      </ToastProvider></MonthStatesProvider></PrivacyProvider>,
    )
    expect(await screen.findByText('January is closed. Reopen it to change this.')).toBeVisible()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })

  it('keeps a load error in sight', async () => {
    renderPanel({ annotation: undefined, loadError: new Error('boom'), onRetryLoad: () => {} })
    await settle()
    expect(screen.getByRole('alert')).toBeVisible()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })

  it('starts closed again on another payment', async () => {
    const user = userEvent.setup()
    const wrap = txn => (
      <PrivacyProvider><ToastProvider><AnnotationPanel txn={txn} annotation={null} onClose={() => {}} /></ToastProvider></PrivacyProvider>
    )
    const view = render(wrap(TXN))
    await user.click(more())
    view.rerender(wrap({ ...TXN, id: 200 }))
    await settle()
    expect(more()).toHaveAttribute('aria-expanded', 'false')
  })
})

describe('AnnotationPanel pressing Update with words still unsaved', () => {
  const ANN = { id: 5, category: 'Food', subcategory: null, tags: [], source: 'llm' }
  const more = () => screen.getByRole('button', { name: /^More/ })
  const NOTED = { ...TXN, note: 'dinner out', note_is_yours: true, change_id: 'n1' }
  const note = () => screen.getByRole('textbox', { name: 'Your note' })
  const toasted = () => toastSpy.mock.calls.map(c => [c[0], c[1], c[2]?.action?.changes])

  async function typeNote(user, props = {}) {
    const spies = { onClose: vi.fn(), onSaved: vi.fn(), onNoted: vi.fn() }
    renderPanel({ annotation: ANN, devMode: false, ...spies, ...props })
    await act(async () => {})
    await user.click(more())
    await user.click(screen.getByRole('button', { name: 'Edit note' }))
    await user.type(note(), ' out')
    await user.click(more())
    return spies
  }

  beforeEach(() => {
    mockApi.put = vi.fn().mockResolvedValue(NOTED)
    mockApi.patch.mockResolvedValue({ id: 5, change_id: 'c1' })
  })

  it('saves the note with the category, and one Undo covers both', async () => {
    const user = userEvent.setup()
    const { onClose, onNoted } = await typeNote(user)
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(onClose).toHaveBeenCalled())
    expect(mockApi.put).toHaveBeenCalledWith('/transactions/100/note', { note: 'dinner out' })
    expect(onNoted).toHaveBeenCalledWith(NOTED)
    expect(toasted()).toEqual([['Categorised Swiggy as Food and saved your note', 'success', ['n1', 'c1']]])
  })

  it('saves nothing else and stays open when the note is not saved', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockRejectedValue(new Error('boom'))
    const { onClose, onSaved } = await typeNote(user)
    await user.click(screen.getByRole('button', { name: 'Update' }))
    expect(mockApi.patch).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    expect(note()).toBeVisible()
    expect(note()).toHaveValue('dinner out')
    expect(toasted()).toEqual([["Couldn't save the note. Unomic isn't answering.", 'error', undefined]])
  })

  it('reports only the note when the category is not saved, and stays open', async () => {
    const user = userEvent.setup()
    mockApi.patch.mockRejectedValue(new Error('boom'))
    const { onClose, onSaved } = await typeNote(user)
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(toasted()).toHaveLength(2))
    expect(toasted()).toEqual([
      ['Note saved for Swiggy', 'success', ['n1']],
      ["Couldn't save. Unomic isn't answering.", 'error', undefined],
    ])
    expect(onClose).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
  })

  const guessed = { id: 7, category: 'Food', subcategory: null, tags: [], confidence: 0.4, source: 'llm' }

  it('saves the note before confirming a guess, and hands its change to the message', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn().mockResolvedValue(true)
    await typeNote(user, { txn: { ...TXN, guess: true }, annotation: guessed, onConfirm })
    await user.click(screen.getByRole('button', { name: "Yes, that's right" }))
    await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.anything(), guessed, { changeId: 'n1', done: 'saved' }))
    expect(mockApi.put).toHaveBeenCalled()
    expect(toasted()).toEqual([])
  })

  it('does not confirm when the note is not saved', async () => {
    const user = userEvent.setup()
    mockApi.put = vi.fn().mockRejectedValue(new Error('boom'))
    const onConfirm = vi.fn()
    await typeNote(user, { txn: { ...TXN, guess: true }, annotation: guessed, onConfirm })
    await user.click(screen.getByRole('button', { name: "Yes, that's right" }))
    expect(onConfirm).not.toHaveBeenCalled()
    expect(note()).toHaveValue('dinner out')
  })

  it('reports the note when the confirm after it fails', async () => {
    const user = userEvent.setup()
    await typeNote(user, { txn: { ...TXN, guess: true }, annotation: guessed, onConfirm: vi.fn().mockResolvedValue(false) })
    await user.click(screen.getByRole('button', { name: "Yes, that's right" }))
    await waitFor(() => expect(toasted()).toEqual([['Note saved for Swiggy', 'success', ['n1']]]))
  })

  it.each([
    ['moving on', user => user.tab()],
    ['Escape', user => user.keyboard('{Escape}')],
  ])('leaves half typed text in the Tags field on %s', async (_, leave) => {
    const user = userEvent.setup()
    renderPanel({ annotation: ANN })
    await act(async () => {})
    await user.click(more())
    await user.type(screen.getByLabelText('Tags'), 'trip')
    await leave(user)
    expect(screen.getByLabelText('Tags')).toHaveValue('trip')
    expect(screen.queryByRole('button', { name: 'Remove tag trip' })).not.toBeInTheDocument()
  })

  it('saves half typed text as a tag on Update, even from an unchanged guess', async () => {
    const user = userEvent.setup()
    const onConfirm = vi.fn()
    renderPanel({ txn: { ...TXN, guess: true }, annotation: { ...guessed, tags: ['home'] }, onConfirm })
    await act(async () => {})
    await user.click(more())
    await user.type(screen.getByLabelText('Tags'), ' trip ')
    expect(screen.queryByRole('button', { name: "Yes, that's right" })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/annotations/7', expect.objectContaining({ tags: ['home', 'trip'] })))
    expect(onConfirm).not.toHaveBeenCalled()
  })

  it('does not save a half typed tag twice', async () => {
    const user = userEvent.setup()
    renderPanel({ annotation: { ...ANN, tags: ['trip'] } })
    await act(async () => {})
    await user.click(more())
    await user.type(screen.getByLabelText('Tags'), 'trip')
    await user.click(screen.getByRole('button', { name: 'Update' }))
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalledWith('/annotations/5', { category: 'Food', subcategory: null }))
  })

  it('counts half typed text in More, and shows it before closing over it', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderPanel({ txn: { ...TXN, note: null }, annotation: ANN, onClose })
    await act(async () => {})
    await user.click(more())
    await user.type(screen.getByLabelText('Tags'), 'trip')
    await user.click(more())
    expect(more()).toHaveAccessibleName('More 1 tag')
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Tags')).toHaveFocus()
    expect(screen.getByLabelText('Tags')).toHaveValue('trip')
  })

  it.each([
    ['Escape', user => user.keyboard('{Escape}')],
    ['the Close button', user => user.click(screen.getByRole('button', { name: 'Close' }))],
    ['the backdrop', user => user.click(screen.getByRole('dialog'))],
  ])('opens More on the unsaved note instead of closing with %s', async (_, close) => {
    const user = userEvent.setup()
    const { onClose } = await typeNote(user)
    await close(user)
    expect(onClose).not.toHaveBeenCalled()
    expect(more()).toHaveAttribute('aria-expanded', 'true')
    expect(note()).toHaveFocus()
    expect(note()).toHaveValue('dinner out')
    // The next Escape is the form's own: it cancels the note.
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('textbox', { name: 'Your note' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('opens More on unsaved tags instead of closing', async () => {
    const user = userEvent.setup()
    const onClose = vi.fn()
    renderPanel({ annotation: ANN, onClose })
    await act(async () => {})
    await user.click(more())
    await user.type(screen.getByLabelText('Tags'), 'trip{Enter}')
    await user.click(more())
    await user.keyboard('{Escape}')
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByLabelText('Tags')).toHaveFocus()
    await user.keyboard('{Escape}{Escape}')
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('discards with Cancel, which says so', async () => {
    const user = userEvent.setup()
    const { onClose } = await typeNote(user)
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalled()
    expect(mockApi.put).not.toHaveBeenCalled()
  })
})
