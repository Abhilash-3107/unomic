import { describe, it, expect, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi } = vi.hoisted(() => ({ mockApi: { get: vi.fn() } }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))

import ModelLine from './ModelLine.jsx'

const CFG = { llm_provider: 'ollama', ollama_url: 'http://localhost:11434', ollama_model: 'qwen3.5:4b', llm_base_url: '', llm_model: '', local_llm_model: 'qwen3.5-4b-q4_k_m' }
const show = async (cfg, reach = { ok: true, detail: '' }) => {
  mockApi.get.mockImplementation(path => Promise.resolve(path === '/config/llm' ? { ...CFG, ...cfg } : reach))
  render(<MemoryRouter><ModelLine /></MemoryRouter>)
  return (await screen.findByRole('link')).closest('p')
}

describe('ModelLine', () => {
  it.each([
    [{}, 'Categorised by Qwen 3.5 4B, on this computer. Change'],
    [{ llm_provider: 'local' }, 'Categorised by Qwen 3.5 4B, on this computer. Change'],
    [{ ollama_url: 'http://192.0.2.7:11434' }, 'Categorised by Qwen 3.5 4B, on 192.0.2.7. Change'],
    [{ ollama_model: 'big:cloud' }, 'Categorised by big:cloud, cloud hosted. Change'],
    [{ llm_provider: 'openai', llm_model: 'gpt-6-luna', llm_base_url: 'https://api.openai.com/v1' }, 'Categorised by GPT-6 Luna, cloud hosted. Change'],
    [{ llm_provider: 'openai', llm_model: 'mine', llm_base_url: 'http://127.0.0.1:1234/v1' }, 'Categorised by mine, on this computer. Change'],
    [{ llm_provider: 'none' }, "No AI model is used, only rules and remembered payees. The rest is left for you. Change"],
  ])('names the model in use and where it runs: %o', async (cfg, words) => {
    expect(await show(cfg)).toHaveTextContent(words)
    expect(screen.getByRole('link')).toHaveAttribute('href', '/settings/categorising')
  })

  it('says that the model cannot be used, and why', async () => {
    await show({}, { ok: false, detail: "Ollama isn't running. Open it, then try again." })
    expect(await screen.findByRole('status')).toHaveTextContent("Qwen 3.5 4B can't be used right now. Ollama isn't running.")
  })

  it('says that it is downloading, and looks again until it is there', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    await show({ llm_provider: 'local' }, { ok: true, detail: '', downloading: true })
    expect(await screen.findByRole('status')).toHaveTextContent('Qwen 3.5 4B is downloading. Your statement is categorised when it is ready.')
    mockApi.get.mockResolvedValue({ ok: true, detail: '' })
    await act(() => vi.advanceTimersByTimeAsync(5000))
    expect(screen.getByText(/Categorised by/)).toBeInTheDocument()
    vi.useRealTimers()
  })
})
