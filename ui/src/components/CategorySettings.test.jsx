import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), post: vi.fn(), patch: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi, ApiError: class extends Error {} }))
const noopToast = vi.fn()
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => noopToast }))

const resetPicker = vi.hoisted(() => vi.fn())
vi.mock('./CategoryPicker.jsx', () => ({ resetCategoryPickerCache: resetPicker }))

import CategorySettings from './CategorySettings.jsx'
import { announceUndone } from '../lib/undone.js'

const CATS = [
  { id: 'food', name: 'Food', parent_id: null },
  { id: 'cafe', name: 'Cafes', parent_id: 'food' },
  { id: 'rest', name: 'Restaurants', parent_id: 'food' },
  { id: 'travel', name: 'Travel', parent_id: null },
]

// A closed category is one line; its name and how many it holds open it.
const openFood = async () => fireEvent.click(await screen.findByRole('button', { name: /^Food 2 subcategories/ }))

describe('CategorySettings when a reload fails after a change', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.post.mockResolvedValue({ moved: 2 })
  })

  it('says the list may be out of date, with Retry, instead of silently showing the old one', async () => {
    let failing = false
    mockApi.get.mockImplementation(path => {
      if (failing) return Promise.reject(new TypeError('Failed to fetch'))
      return Promise.resolve(path === '/categories' ? CATS : { duplicates: [], orphans: [] })
    })
    render(<CategorySettings />)
    await openFood()
    expect(screen.getByText('Cafes')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    failing = true
    fireEvent.click(screen.getAllByRole('button', { name: /^Merge .* into another subcategory$/ })[0])
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Couldn't load your categories.")

    failing = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  })
})

describe('CategorySettings controls', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? CATS : { duplicates: [], orphans: [] }))
    mockApi.post.mockResolvedValue({})
    mockApi.patch.mockResolvedValue({})
  })

  it('names every subcategory action and shows it without a hover, so a keyboard or a touch screen can reach it', async () => {
    render(<CategorySettings />)
    await openFood()
    // Not hidden until hovered: nothing in the row carries an opacity of zero.
    const rename = screen.getByRole('button', { name: 'Rename Cafes' })
    expect(rename.className).not.toMatch(/opacity-0/)
    expect(rename.parentElement.className).not.toMatch(/opacity-0/)
    expect(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add a subcategory to Food' })).toBeInTheDocument()
  })

  it('renames in place with a named field and named save and cancel buttons, and Escape cancels', async () => {
    render(<CategorySettings />)
    await openFood()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    const field = screen.getByRole('textbox', { name: 'New name for Cafes' })
    expect(field).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Save name' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Cancel rename' })).toBeInTheDocument()
    fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'New name for Cafes' })).not.toBeInTheDocument()
  })

  it('says which subcategory was renamed, and to what', async () => {
    mockApi.patch.mockResolvedValue({ change_id: 'c1' })
    render(<CategorySettings />)
    await openFood()
    fireEvent.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'New name for Cafes' }), { target: { value: 'R1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }))
    await waitFor(() => expect(noopToast.mock.calls.at(-1)?.[0]).toBe('Renamed Cafes to R1'))
  })

  it('says which subcategory was merged into which', async () => {
    mockApi.post.mockResolvedValue({ moved: 2, change_id: 'c1' })
    render(<CategorySettings />)
    await openFood()
    fireEvent.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    await waitFor(() => expect(noopToast.mock.calls.at(-1)?.[0]).toBe('Merged "Cafes" into "Restaurants" - 2 transactions moved'))
  })
})

describe('CategorySettings closed groups', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? CATS : { duplicates: [], orphans: [] }))
    mockApi.post.mockResolvedValue({ moved: 1, change_id: 'c1' })
    mockApi.patch.mockResolvedValue({ change_id: 'c1' })
  })
  const food = () => screen.getByRole('button', { name: /^Food / })

  it('shows one closed line per category with how many it holds', async () => {
    render(<CategorySettings />)
    expect(await screen.findByRole('button', { name: /^Food 2 subcategories/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: /^Travel No subcategories/ })).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText('Cafes')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Add a subcategory to Food' })).not.toBeInTheDocument()
  })

  it('stays open after a change in it, and after its undo', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    await user.keyboard('{Control>}a{/Control}Tea{Enter}')
    await waitFor(() => expect(mockApi.patch).toHaveBeenCalled())
    expect(food()).toHaveAttribute('aria-expanded', 'true')
    await act(async () => announceUndone({ ids: ['c1'], transactions: [] }))
    expect(food()).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Cafes')).toBeInTheDocument()
  })

  it('returns focus to the Add button when adding is cancelled or saved', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    const add = () => screen.getByRole('button', { name: 'Add a subcategory to Food' })
    await user.click(add())
    expect(screen.getByRole('textbox', { name: 'New subcategory in Food' })).toHaveFocus()
    await user.keyboard('{Escape}')
    expect(add()).toHaveFocus()
    await user.click(add())
    await user.keyboard('Bakery{Enter}')
    await waitFor(() => expect(add()).toHaveFocus())
  })

  it('returns focus to the rename and merge buttons on cancel', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    await user.keyboard('{Escape}')
    expect(screen.getByRole('button', { name: 'Rename Cafes' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    expect(screen.getByRole('combobox', { name: 'Merge Cafes into' })).toHaveFocus()
    await user.click(screen.getByRole('button', { name: 'Cancel merge' }))
    expect(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' })).toHaveFocus()
  })

  it('puts focus on the category after a merge took the row away', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    await user.selectOptions(screen.getByRole('combobox'), 'rest')
    await waitFor(() => expect(food()).toHaveFocus())
  })

  it('keeps a half-typed name when the category is closed and opened again', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: 'Add a subcategory to Food' }))
    await user.keyboard('Bak')
    await user.click(food())
    await user.click(food())
    expect(screen.getByRole('textbox', { name: 'New subcategory in Food' })).toHaveValue('Bak')
    expect(food()).toHaveFocus()
  })
})

describe('CategorySettings after a change', () => {
  const dup = name => ({ category: 'Food', keep: { id: 'rest', name: 'Restaurants', uses: 2 }, merge: { id: name, name, uses: 1 } })
  let duplicates
  beforeEach(() => {
    vi.clearAllMocks()
    duplicates = []
    mockApi.get.mockImplementation(path => Promise.resolve(path === '/categories' ? CATS : { duplicates, orphans: [] }))
    mockApi.post.mockResolvedValue({ moved: 1, change_id: 'c1' })
    mockApi.patch.mockResolvedValue({ change_id: 'c1' })
  })

  it('has the rule form read the categories again after an add, a rename and a merge', async () => {
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: 'Add a subcategory to Food' }))
    await user.keyboard('Bakery{Enter}')
    await waitFor(() => expect(resetPicker).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'Rename Cafes' }))
    await user.keyboard('{Enter}')
    await waitFor(() => expect(resetPicker).toHaveBeenCalledTimes(2))
    await user.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    await user.selectOptions(screen.getByRole('combobox'), 'rest')
    await waitFor(() => expect(resetPicker).toHaveBeenCalledTimes(3))
  })

  it.each([
    ['adds', 'Add a subcategory to Food', 'Bakery{Enter}{Enter}', 'post'],
    ['renames', 'Rename Cafes', '{Enter}{Enter}', 'patch'],
  ])('%s once on a double Enter', async (_how, button, keys, method) => {
    mockApi[method].mockImplementation(() => new Promise(() => {}))
    const user = userEvent.setup()
    render(<CategorySettings />)
    await openFood()
    await user.click(screen.getByRole('button', { name: button }))
    await user.keyboard(keys)
    expect(mockApi[method]).toHaveBeenCalledTimes(1)
  })

  it('merges once when a merge is chosen twice', async () => {
    mockApi.post.mockImplementation(() => new Promise(() => {}))
    render(<CategorySettings />)
    await openFood()
    fireEvent.click(screen.getByRole('button', { name: 'Merge Cafes into another subcategory' }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'rest' } })
    expect(mockApi.post).toHaveBeenCalledTimes(1)
  })

  it('moves focus to the next suggestion after a tidy-up merge, then to the heading', async () => {
    duplicates = [dup('Cafe'), dup('Diner')]
    mockApi.post.mockImplementation(() => {
      duplicates = duplicates.slice(1)
      return Promise.resolve({ moved: 1 })
    })
    const user = userEvent.setup()
    render(<CategorySettings />)
    const merge = () => screen.getAllByRole('button', { name: /^(Merge into|Move 1 transaction)/ })[0]
    await screen.findByText('Tidy up')
    await user.click(merge())
    await user.click(merge())
    await waitFor(() => expect(screen.getByRole('button', { name: 'Merge into "Restaurants"' })).toHaveFocus())
    expect(resetPicker).toHaveBeenCalled()
    await user.click(merge())
    await user.click(merge())
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Categories' })).toHaveFocus())
  })
})
