import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi, toast } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), delete: vi.fn() }, toast: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
vi.mock('../contexts/ToastContext.jsx', () => ({ ToastProvider: ({ children }) => children, useToast: () => toast }))

import PermissionList from './PermissionList.jsx'
import { announceDecided } from '../lib/undone.js'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'

const show = () => render(<PermissionList />, { wrapper: PrivacyProvider })

const permission = (id, extra = {}) => ({
  id, action: 'add_note', summary: 'Write a note on one transaction', covers: 'Uber', origin: 'mcp', conversation_id: null,
  created_at: '2025-01-05 10:00:00', last_used_at: null, ...extra,
})
let list
beforeEach(() => {
  vi.clearAllMocks()
  list = [
    permission('p1'),
    permission('p2', { summary: 'Name one transaction', origin: 'chat', last_used_at: '2025-02-01 10:00:00' }),
  ]
  mockApi.get.mockImplementation(() => Promise.resolve([...list]))
  mockApi.delete.mockImplementation(path => {
    list = list.filter(p => !path.endsWith(p.id))
    return Promise.resolve({ revoked: 1 })
  })
})

describe('what is always allowed', () => {
  it('says what, for whom, since when and when it was last used', async () => {
    show()
    const [first, second] = await screen.findAllByRole('listitem')
    expect(first).toHaveTextContent('Write a note on one transaction, for Uber')
    expect(first).toHaveTextContent('Every connected assistant · Since 05 Jan 2025 · Not used yet')
    expect(second).toHaveTextContent('The assistant in this app · Since 05 Jan 2025 · Last used 01 Feb 2025')
  })

  it('removes one, and keeps the keyboard in the list', async () => {
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Remove: Write a note on one transaction, for Uber' }))
    expect(mockApi.delete).toHaveBeenCalledWith('/assistant/permissions/p1')
    await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1))
    expect(screen.getByRole('heading', { name: 'Always allowed' })).toHaveFocus()
  })

  it('is not there at all when nothing is always allowed', async () => {
    list = []
    const { container } = show()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
    await act(async () => {})
    expect(container).toBeEmptyDOMElement()
  })

  it('stays, saying so, when the last one was just removed, so the keyboard has somewhere to be', async () => {
    list = [permission('p1')]
    show()
    await userEvent.click(await screen.findByRole('button', { name: /^Remove: / }))
    expect(await screen.findByText('Nothing is always allowed now.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Always allowed' })).toHaveFocus()
  })

  it('appears when something becomes allowed while the page is open', async () => {
    list = []
    show()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalled())
    list = [permission('p1')]
    await act(async () => announceDecided())
    expect(await screen.findByRole('heading', { name: 'Always allowed' })).toBeInTheDocument()
  })

  it('never reads a failed load as nothing', async () => {
    mockApi.get.mockRejectedValue(Object.assign(new Error('x'), { status: 500 }))
    show()
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Always allowed' })).toBeInTheDocument()
  })

  it('keeps the section and the keyboard when a retry finds nothing', async () => {
    mockApi.get.mockRejectedValueOnce(Object.assign(new Error('x'), { status: 500 }))
    list = []
    show()
    await userEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Nothing is always allowed now.')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Always allowed' })).toHaveFocus()
  })
})
