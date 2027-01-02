import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn(), put: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))

import YourNameSettings from './YourNameSettings.jsx'

const CALL = 'What should we call you?'
const BANK = 'Your name as your bank prints it'
const field = name => screen.findByRole('textbox', { name })
const save = () => screen.getByRole('button', { name: 'Save' })
const down = () => Object.assign(new Error('boom'), { status: 500 })

describe('Your name in Settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockApi.get.mockResolvedValue({ name: 'Tara', bank_name: 'TARA EXAMPLE' })
    mockApi.put.mockImplementation((_, you) => Promise.resolve({ ...you, updated: 0 }))
  })

  it('shows what is kept, and Save is off until something has changed', async () => {
    const user = userEvent.setup()
    render(<YourNameSettings />)
    expect(screen.getByRole('region', { name: 'Your name' })).toBeInTheDocument()
    expect(await field(CALL)).toHaveValue('Tara')
    expect(await field(BANK)).toHaveValue('TARA EXAMPLE')
    expect(await field(BANK)).toHaveAccessibleDescription(/^Your full name, as on your statement\./)
    for (const label of [CALL, BANK]) expect(await field(label)).toHaveAttribute('maxlength', '80')
    expect(save()).toHaveAttribute('aria-disabled', 'true')
    await user.type(await field(CALL), ' {Enter}') // a space is no change
    await user.click(save())
    expect(mockApi.put).not.toHaveBeenCalled()

    await user.type(await field(BANK), ' NAME')
    expect(save()).not.toHaveAttribute('aria-disabled')
    await user.click(save())
    expect(mockApi.put).toHaveBeenCalledWith('/config/you', { name: 'Tara', bank_name: 'TARA EXAMPLE NAME' })
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'))
    expect(save()).toHaveFocus()
  })

  it('clears a name with an empty field, and does not fill it again from the other', async () => {
    const user = userEvent.setup()
    render(<YourNameSettings />)
    await user.clear(await field(BANK))
    await user.click(save())
    expect(mockApi.put).toHaveBeenCalledWith('/config/you', { name: 'Tara', bank_name: '' })
    await waitFor(() => expect(save()).toHaveAttribute('aria-disabled', 'true'))
    await user.type(await field(CALL), 'n')
    expect(await field(BANK)).toHaveValue('')
  })

  it('fills the bank name from the first for someone who never gave one', async () => {
    mockApi.get.mockResolvedValue({ name: '', bank_name: '' })
    const user = userEvent.setup()
    render(<YourNameSettings />)
    await user.type(await field(CALL), 'Tara')
    expect(await field(BANK)).toHaveValue('Tara')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(mockApi.put).toHaveBeenCalledWith('/config/you', { name: 'Tara', bank_name: 'Tara' }))
    expect(await field(CALL)).toHaveValue('Tara')
  })

  it('says in place that it could not be loaded, and loads it on Retry', async () => {
    mockApi.get.mockRejectedValueOnce(down())
    const user = userEvent.setup()
    render(<YourNameSettings />)
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your name.")
    expect(screen.queryByRole('textbox')).toBeNull()
    await user.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await field(CALL)).toHaveValue('Tara')
  })

  it('says in place that it could not be saved, and keeps what was typed', async () => {
    mockApi.put.mockRejectedValueOnce(down())
    const user = userEvent.setup()
    render(<YourNameSettings />)
    await user.type(await field(CALL), '!')
    await user.click(save())
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your name.")
    expect(await field(CALL)).toHaveValue('Tara!')
    await user.click(save())
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect(mockApi.put).toHaveBeenCalledTimes(2)
  })

  it('keeps what is typed while it saves', async () => {
    let answer
    mockApi.put.mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
    const user = userEvent.setup()
    render(<YourNameSettings />)
    await user.type(await field(CALL), '!')
    await user.click(save())
    await user.type(await field(CALL), '?')
    answer({ name: 'Tara!', bank_name: 'TARA EXAMPLE', updated: 0 })
    await waitFor(() => expect(save()).not.toHaveAttribute('aria-disabled'))
    expect(await field(CALL)).toHaveValue('Tara!?')
  })
})
