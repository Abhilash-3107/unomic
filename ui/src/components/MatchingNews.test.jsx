import { describe, it, expect, vi, beforeEach } from 'vitest'
import { act, render } from '@testing-library/react'

const { mockApi, state, toast } = vi.hoisted(() => ({ mockApi: { get: vi.fn() }, state: { job: null }, toast: vi.fn() }))
vi.mock('../lib/api.js', () => ({ api: mockApi }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => state }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))

import MatchingNews from './MatchingNews.jsx'

const WHY = 'The built-in matcher could not be downloaded.'
const BROKEN = { embeddings: 'unavailable', embeddings_message: WHY, embedding_provider: 'local', llm_provider: 'openai', ollama: 'unavailable' }

// A run that the app saw at work, and its end.
async function run(health, kind = 'annotate') {
  mockApi.get.mockResolvedValue(health)
  state.job = { id: 'j', kind, status: 'running' }
  const { rerender, unmount } = render(<MatchingNews />)
  expect(mockApi.get).not.toHaveBeenCalled()
  state.job = null
  await act(async () => rerender(<MatchingNews />))
  unmount()
  mockApi.get.mockClear()
}

describe('MatchingNews', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.clear() })

  it('says once why similar transactions were not matched, and stays until it is closed', async () => {
    await run(BROKEN)
    await run(BROKEN)
    expect(toast).toHaveBeenCalledTimes(1)
    expect(toast).toHaveBeenCalledWith(`Similar transactions were not matched. ${WHY}`, 'info', { duration: 0, key: 'matching' })
  })

  it('says it again when it fails after it has worked, or for another reason', async () => {
    await run(BROKEN)
    await run({ ...BROKEN, embeddings: 'ok', embeddings_message: '' })
    await run(BROKEN)
    await run({ ...BROKEN, embeddings_message: 'Another reason.' })
    expect(toast).toHaveBeenCalledTimes(3)
  })

  it.each([
    ['matching works', { embeddings: 'ok' }],
    ['it was turned off', { embeddings: 'off' }],
    ['there is no AI model', { llm_provider: 'none' }],
    ['Ollama is only stopped', { embedding_provider: 'ollama' }],
  ])('says nothing when %s', async (_, health) => {
    await run({ ...BROKEN, ...health })
    expect(toast).not.toHaveBeenCalled()
  })

  it('says nothing after a job that categorised nothing', async () => {
    await run(BROKEN, 'model_download')
    expect(toast).not.toHaveBeenCalled()
  })
})
