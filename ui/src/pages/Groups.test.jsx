import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react'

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
import { MemoryRouter } from '../test/router.jsx'
import People from './People.jsx'

const GROUPS = [
  { id: 'g1', name: 'Goa Trip', labels: [], note: null, summary: { member_count: 0, settle_up: [] } },
]

// The view of People, as the app draws it: the button that makes a group is in its header.
const renderGroups = () => render(<PrivacyProvider><MemoryRouter><People view="groups" /></MemoryRouter></PrivacyProvider>)
const group = (id, name) => ({ ...GROUPS[0], id, name })
const EIGHT = [...GROUPS, ...Array.from({ length: 7 }, (_, i) => group(`f${i}`, `Filler ${i}`))]
const newGroup = () => screen.getByRole('button', { name: 'New group' })
const openNew = () => {
  newGroup().focus()
  fireEvent.click(newGroup())
  return screen.getByRole('dialog', { name: 'New group' })
}
const nameIn = dialog => within(dialog).getByRole('textbox', { name: 'Name' })

describe('Groups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue(GROUPS)
  })

  it('says the list could not load, never "No groups yet", and recovers on Retry', async () => {
    mockApi.get.mockRejectedValue(new TypeError('Failed to fetch'))
    renderGroups()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your groups.")
    expect(screen.queryByText('No groups yet')).not.toBeInTheDocument()
    mockApi.get.mockResolvedValue(GROUPS)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Goa Trip')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('shows a refused duplicate beside the name and clears it on typing', async () => {
    mockApi.post.mockRejectedValue(Object.assign(new Error('You already have a group called "Goa Trip".'), { status: 409 }))
    renderGroups()
    await screen.findByText('Goa Trip')
    const dialog = openNew()
    fireEvent.change(nameIn(dialog), { target: { value: 'goa trip' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create group' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('You already have a group called "Goa Trip".')
    fireEvent.change(nameIn(dialog), { target: { value: 'goa trip 2' } })
    expect(within(dialog).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('has no form and no search box until they are needed', async () => {
    renderGroups()
    await screen.findByText('Goa Trip')
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    expect(newGroup()).toBeInTheDocument()
  })

  it('opens the name field with focus, keeps the typed name when closed, and hands focus back', async () => {
    renderGroups()
    await screen.findByText('Goa Trip')
    let dialog = openNew()
    expect(nameIn(dialog)).toHaveFocus()
    expect(within(dialog).getByRole('button', { name: 'Create group' })).toBeDisabled()
    fireEvent.change(nameIn(dialog), { target: { value: 'Pune' } })
    fireEvent.keyDown(nameIn(dialog), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(newGroup()).toHaveFocus()
    dialog = openNew()
    expect(nameIn(dialog)).toHaveValue('Pune')
    expect(within(dialog).getByRole('button', { name: 'Create group' })).toBeEnabled()
  })

  it('offers the same button when there is no group, and focus lands on the header one after creating', async () => {
    let list = []
    mockApi.get.mockImplementation(() => Promise.resolve(list))
    mockApi.post.mockImplementation(() => { list = GROUPS; return Promise.resolve({ ...GROUPS[0] }) })
    renderGroups()
    await screen.findByText('No groups yet')
    const [header, inEmpty] = screen.getAllByRole('button', { name: 'New group' })
    expect(header).toBeInTheDocument()
    inEmpty.focus()
    fireEvent.click(inEmpty)
    const dialog = screen.getByRole('dialog', { name: 'New group' })
    fireEvent.change(nameIn(dialog), { target: { value: 'Goa Trip' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create group' }))
    await screen.findByText('Goa Trip')
    expect(mockApi.post).toHaveBeenCalledWith('/groups', { name: 'Goa Trip' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(newGroup()).toHaveFocus()
  })

  it('shows a search box from eight groups, which finds by name', async () => {
    mockApi.get.mockResolvedValue(EIGHT)
    renderGroups()
    const box = await screen.findByRole('searchbox', { name: 'Search groups' })
    fireEvent.change(box, { target: { value: 'goa' } })
    expect(screen.getByRole('button', { name: 'Expand Goa Trip' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Expand Filler 0' })).not.toBeInTheDocument()
    fireEvent.change(box, { target: { value: 'zzz' } })
    expect(screen.getByText('No group matches.')).toBeInTheDocument()
    expect(screen.queryByText('No groups yet')).not.toBeInTheDocument()
    expect(screen.getByText('8 groups')).toBeInTheDocument()
  })

  it('puts focus on the next group, or on New group, once one is deleted', async () => {
    let list = [GROUPS[0], group('g2', 'Pune')]
    mockApi.get.mockImplementation(() => Promise.resolve(list))
    mockApi.delete.mockImplementation(path => { list = list.filter(g => !path.endsWith(g.id)); return Promise.resolve(null) })
    renderGroups()
    const remove = async name => {
      fireEvent.click(await screen.findByRole('button', { name: `Delete group ${name}` }))
      const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' })
      await act(async () => { fireEvent.click(confirm) })
    }
    await remove('Goa Trip')
    await waitFor(() => expect(screen.getByRole('button', { name: 'Expand Pune' })).toHaveFocus())
    await remove('Pune')
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'New group' })[0]).toHaveFocus())
  })

  it('merges an edited group into the list', async () => {
    mockApi.patch.mockResolvedValue({ ...GROUPS[0], name: 'Goa 2026' })
    renderGroups()
    await screen.findByText('Goa Trip')
    fireEvent.click(screen.getByRole('button', { name: 'Edit Goa Trip' }))
    fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Goa 2026' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(await screen.findByText('Goa 2026')).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByText('Goa Trip')).not.toBeInTheDocument())
  })

  it('shows why a delete was refused inside the dialog, which stays open', async () => {
    mockApi.delete.mockRejectedValue(Object.assign(new Error('October 2026 is closed. Reopen it to change this group.'), { status: 409 }))
    renderGroups()
    await screen.findByText('Goa Trip')
    fireEvent.click(screen.getByRole('button', { name: 'Delete group Goa Trip' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('October 2026 is closed. Reopen it to change this group.')
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })
})
