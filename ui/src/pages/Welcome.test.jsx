import { describe, it, expect, beforeEach, vi } from 'vitest'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, toast, ledger, demo, watchJobs } = vi.hoisted(() => ({
  demo: { sample: false, known: true, refresh: vi.fn() },
  watchJobs: vi.fn(),
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  toast: vi.fn(),
  ledger: { months: [], accounts: [], loading: false, error: null, reload: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ledger }))
vi.mock('../contexts/MonthStatesContext.jsx', () => ({ useMonthStates: () => ({ reload: vi.fn() }) }))
vi.mock('../contexts/DemoDataContext.jsx', () => ({ useDemoData: () => demo }))

vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null, watchJobs }) }))

const { refreshStatus } = vi.hoisted(() => ({ refreshStatus: vi.fn() }))
vi.mock('../contexts/ChatContext.jsx', () => ({ useChat: () => ({ refreshStatus }) }))

import FirstRunGate from '../components/FirstRunGate.jsx'
import { ModelChosenProvider } from '../contexts/ModelChosenContext.jsx'
import Welcome from './Welcome.jsx'

const LLM = {
  llm_provider: 'none', ollama_url: 'http://localhost:11434', ollama_model: 'qwen3.5:4b',
  llm_base_url: '', llm_model: '', llm_api_key_set: false, local_llm_model: 'qwen3.5-4b-q4_k_m', embedding_provider: 'local',
}
let server
const serve = (over = {}) => {
  server = { '/config': { model_chosen: false }, '/config/llm': LLM, '/health': { ollama: 'ok' }, '/config/you': { name: '', bank_name: '' }, '/config/llm/reach': { ok: true, detail: '' }, ...over }
  mockApi.get.mockImplementation(path => (server[path] instanceof Error ? Promise.reject(server[path]) : Promise.resolve(server[path])))
  mockApi.put.mockImplementation((path, body) => Promise.resolve(path === '/config/llm' ? { ...LLM, ...body } : body))
  mockApi.post.mockResolvedValue({ ok: true, detail: '' })
}
const refusal = (status, message) => Object.assign(new Error(message), { status })

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}
const at = () => screen.getByTestId('where').textContent
const open = async path => {
  render(
    <ModelChosenProvider>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="welcome/:step?" element={<Welcome />} />
          <Route path="*" element={<FirstRunGate><p>the app</p></FirstRunGate>} />
        </Routes>
      </MemoryRouter>
    </ModelChosenProvider>,
  )
  await waitFor(() => expect(screen.queryByText('Loading…')).not.toBeInTheDocument())
}

beforeEach(() => {
  vi.clearAllMocks()
  Object.assign(demo, { sample: false, known: true })
  Object.assign(ledger, { months: [], accounts: [], loading: false, error: null })
  serve()
})

describe('who is sent to the first run', () => {
  it.each(['/', '/month', '/add', '/check'])('a new ledger opened at %s', async path => {
    await open(path)
    await waitFor(() => expect(at()).toBe('/welcome'))
  })

  it.each(['/settings/data', '/people'])('nobody from %s, so a backup can be restored', async path => {
    await open(path)
    expect(screen.getByText('the app')).toBeInTheDocument()
    expect(at()).toBe(path)
  })

  const STAYS = [
    ['a choice was made', () => serve({ '/config': { model_chosen: true } })],
    ['the server does not say', () => serve({ '/config': {} })],
    ['the server does not answer', () => serve({ '/config': new Error('down') })],
    ['the sample data is loaded', () => { demo.sample = true }],
  ]
  it('nobody from Check with the sample data, which has guesses to check', async () => {
    demo.sample = true
    await open('/check')
    expect(await screen.findByText('the app')).toBeInTheDocument()
  })

  it.each(STAYS)('nobody when %s', async (_, given) => {
    given()
    await open('/month')
    expect(await screen.findByText('the app')).toBeInTheDocument()
    expect(at()).toBe('/month')
  })

  it('whoever has a statement an assistant added', async () => {
    ledger.months = [{ month: '2026-10' }]
    await open('/month')
    await waitFor(() => expect(at()).toBe('/welcome'))
  })

  it('whoever adds a statement beside the sample data', async () => {
    demo.sample = true
    await open('/add')
    await waitFor(() => expect(at()).toBe('/welcome'))
  })

  it('nobody before it is known whether the sample data is loaded', async () => {
    demo.known = false
    render(<ModelChosenProvider><MemoryRouter initialEntries={['/month']}><Where /><FirstRunGate>the app</FirstRunGate></MemoryRouter></ModelChosenProvider>)
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/config'))
    expect(at()).toBe('/month')
    expect(screen.getByText('Loading…')).toBeInTheDocument()
  })

  it('the page itself sends away someone who has chosen', async () => {
    serve({ '/config': { model_chosen: true } })
    await open('/welcome')
    await waitFor(() => expect(at()).toBe('/month'))
  })
})

describe('the name', () => {
  const field = name => screen.getByRole('textbox', { name })

  it('fills the bank name from the first until it is edited, and saves both', async () => {
    const user = userEvent.setup()
    await open('/welcome')
    expect(field('What should we call you?')).toHaveFocus()
    await user.keyboard('Tara')
    expect(field('Your name as your bank prints it')).toHaveValue('Tara')
    await user.type(field('Your name as your bank prints it'), ' Example Name')
    await user.type(field('What should we call you?'), '!')
    expect(field('Your name as your bank prints it')).toHaveValue('Tara Example Name')
    await user.keyboard('{Enter}')
    await waitFor(() => expect(at()).toBe('/welcome/ai'))
    expect(mockApi.put).toHaveBeenCalledWith('/config/you', { name: 'Tara!', bank_name: 'Tara Example Name' })
  })

  it.each(['Continue', 'Skip'])('can be left empty with %s, and then nothing is saved', async button => {
    await open('/welcome')
    fireEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(at()).toBe('/welcome/ai'))
    await screen.findByRole('radio', { name: /^No AI model/ })
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('goes on when the names cannot be read or saved', async () => {
    serve({ '/config/you': refusal(500, 'The server had a problem') })
    mockApi.put.mockRejectedValueOnce(refusal(500, 'The server had a problem'))
    await open('/welcome')
    fireEvent.change(field('What should we call you?'), { target: { value: 'Tara' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(at()).toBe('/welcome/ai'))
    await screen.findByRole('radio', { name: /^No AI model/ })
    expect(toast).toHaveBeenCalledWith("Couldn't save your name.", 'error')
  })

  it('shows what was given before', async () => {
    serve({ '/config/you': { name: 'Tara', bank_name: 'TARA EXAMPLE' } })
    await open('/welcome')
    await waitFor(() => expect(field('What should we call you?')).toHaveValue('Tara'))
    expect(field('Your name as your bank prints it')).toHaveValue('TARA EXAMPLE')
  })

  it('takes a name away when both are emptied, and takes no longer one than is kept', async () => {
    serve({ '/config/you': { name: 'Tara', bank_name: 'TARA EXAMPLE' } })
    await open('/welcome')
    await waitFor(() => expect(field('What should we call you?')).toHaveValue('Tara'))
    for (const label of ['What should we call you?', 'Your name as your bank prints it']) {
      expect(field(label)).toHaveAttribute('maxlength', '80')
      fireEvent.change(field(label), { target: { value: '' } })
    }
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(mockApi.put).toHaveBeenCalledWith('/config/you', { name: '', bank_name: '' }))
    await screen.findByRole('radio', { name: /^No AI model/ })
  })
})

describe('which AI', () => {
  const choices = () => screen.getByRole('group', { name: 'Which AI should categorise your transactions?' })
  const pick = name => fireEvent.click(within(choices()).getByRole('radio', { name }))
  const go = (name = 'Continue') => fireEvent.click(screen.getByRole('button', { name }))
  const arrive = async () => { await open('/welcome/ai'); await screen.findByRole('radio', { name: /^No AI model/ }) }

  it('offers the three of Settings with nothing picked, and asks for one', async () => {
    await arrive()
    const radios = within(choices()).getAllByRole('radio')
    expect(radios).toHaveLength(3)
    radios.forEach(r => expect(r).not.toBeChecked())
    go()
    expect(screen.getByText('Choose one to go on.')).toBeInTheDocument()
    expect(mockApi.put).not.toHaveBeenCalled()
    expect(at()).toBe('/welcome/ai')
  })

  it('stores none for now as a choice, and nothing else with it', async () => {
    await arrive()
    pick(/^No AI model/)
    go()
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.put).toHaveBeenCalledWith('/config/llm', { llm_provider: 'none' })
    expect(screen.getByText('the app')).toBeInTheDocument()
  })

  const GPT = { llm_provider: 'openai', llm_base_url: 'https://api.openai.com/v1', llm_model: 'gpt-6-luna' }
  const withKey = async key => {
    await arrive()
    pick(/^A cloud hosted model/)
    fireEvent.click(screen.getByRole('radio', { name: 'GPT' }))
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } })
    await act(async () => go())
  }

  it('takes the keyboard to what is missing', async () => {
    await arrive()
    go()
    expect(within(choices()).getAllByRole('radio')[0]).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveTextContent('Choose one to go on.')
    pick(/^A cloud hosted model/)
    go()
    expect(screen.getByRole('radio', { name: 'Claude' })).toHaveFocus()
    fireEvent.click(screen.getByRole('radio', { name: 'GPT' }))
    go()
    expect(screen.getByLabelText('API key')).toHaveFocus()
    expect(screen.getByLabelText('API key')).toHaveAccessibleDescription(/Enter your OpenAI API key\./)
    expect(mockApi.post).not.toHaveBeenCalled()
  })

  it('tries the key before it stores it', async () => {
    await withKey('sk-made-up')
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.post).toHaveBeenCalledWith('/config/llm/test', { ...GPT, llm_api_key: 'sk-made-up' })
    expect(mockApi.put).toHaveBeenCalledWith('/config/llm', { ...GPT, llm_api_key: 'sk-made-up' })
    expect(mockApi.post.mock.invocationCallOrder[0]).toBeLessThan(mockApi.put.mock.invocationCallOrder[0])
  })

  it('stores nothing with a refused key, and offers no way past it', async () => {
    mockApi.post.mockResolvedValue({ ok: false, detail: 'It did not accept the API key.', key_refused: true })
    await withKey('sk-wrong')
    expect(await screen.findByRole('alert')).toHaveTextContent("This can't be used yet. It did not accept the API key.")
    expect(screen.queryByRole('button', { name: 'Go on anyway' })).not.toBeInTheDocument()
    expect(mockApi.put).not.toHaveBeenCalled()
    mockApi.post.mockResolvedValue({ ok: true, detail: '' })
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-right' } })
    go()
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.put).toHaveBeenCalledTimes(1)
  })

  // What the person turned away from while it was being checked is never stored.
  const TURNS = [
    ['another choice', () => pick(/^No AI model/), '/welcome/ai'],
    ['an edit', () => fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-other' } }), '/welcome/ai'],
    ['another service', () => fireEvent.click(screen.getByRole('radio', { name: 'Claude' })), '/welcome/ai'],
    ['Back', () => fireEvent.click(screen.getByRole('link', { name: 'Back' })), '/welcome'],
    ['leaving', () => fireEvent.click(screen.getByRole('link', { name: 'Restore a backup' })), '/settings/data'],
  ]
  describe.each(TURNS)('a check that %s has overtaken', (_, turn, where) => {
    it.each([['its answer is in', '/config/llm/test'], ['it is stored', '/config']])('before %s stores nothing', async (_, waitsFor) => {
      await arrive()
      pick(/^A cloud hosted model/)
      fireEvent.click(screen.getByRole('radio', { name: 'GPT' }))
      fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-made-up' } })
      let answer
      const late = new Promise(resolve => { answer = resolve })
      const method = waitsFor === '/config' ? mockApi.get : mockApi.post
      const usual = method.getMockImplementation()
      method.mockImplementation(path => (path === waitsFor ? late : usual?.(path) ?? Promise.resolve({ ok: true, detail: '' })))
      go()
      await waitFor(() => expect(method.mock.calls.filter(([path]) => path === waitsFor).length).toBe(waitsFor === '/config' ? 3 : 1))
      await act(async () => turn())
      await act(async () => answer(waitsFor === '/config' ? { model_chosen: false } : { ok: true, detail: '' }))
      expect(at()).toBe(where)
      expect(mockApi.put).not.toHaveBeenCalledWith('/config/llm', expect.anything())
      expect(watchJobs).not.toHaveBeenCalled()
      if (where === '/welcome/ai') expect(screen.getByRole('button', { name: 'Continue' })).not.toHaveAttribute('aria-busy')
    })
  })

  it('loading the sample data instead overtakes it too', async () => {
    await arrive()
    pick(/^On this computer/)
    let answer
    mockApi.post.mockImplementation(path => (path === '/data/demo' ? new Promise(() => {}) : new Promise(resolve => { answer = resolve })))
    go()
    fireEvent.click(screen.getByRole('button', { name: 'Try it with sample data' }))
    await act(async () => answer({ ok: true, detail: '' }))
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('does not wait for ever for an answer', async () => {
    await arrive()
    pick(/^On this computer/)
    vi.useFakeTimers()
    try {
      mockApi.post.mockImplementation(() => new Promise(() => {}))
      go()
      await act(async () => vi.advanceTimersByTime(25_000))
      expect(screen.getByRole('alert')).toHaveTextContent("This can't be used yet. Couldn't reach the model: it took too long to answer.")
      expect(screen.getByRole('button', { name: 'Go on anyway' })).toBeInTheDocument()
      expect(mockApi.put).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['Continue', 'Go on anyway'])('keeps what another tab chose meanwhile, with %s', async button => {
    await arrive()
    mockApi.post.mockResolvedValue({ ok: button === 'Continue', detail: 'Not there.' })
    pick(/^On this computer/)
    if (button === 'Go on anyway') {
      go()
      await screen.findByRole('button', { name: button })
    }
    server['/config'] = { model_chosen: true }
    go(button)
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('says that a model cannot be used, and what going on means', async () => {
    mockApi.post.mockResolvedValue({ ok: false, detail: "Ollama isn't running. Open it, then try again." })
    await arrive()
    pick(/^On this computer/)
    go()
    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent("This can't be used yet. Ollama isn't running.")
    // on a line of its own: what the service says may end in a command to copy
    expect(within(notice).getByText('If you go on now, a statement added before it works is categorised by rules only.')).toBeInTheDocument()
    go('Try again')
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledTimes(2))
    expect(mockApi.put).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByRole('button', { name: 'Go on anyway' }))
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.put).toHaveBeenCalledWith('/config/llm', expect.objectContaining({ llm_provider: 'ollama' }))
  })

  it('goes on while the built-in model is downloading', async () => {
    mockApi.post.mockResolvedValue({ ok: true, detail: '', downloading: true })
    serve({ '/local-llm/status': { extra_installed: true, model_present: false, size: 2.7 * 1024 ** 3, preflight: { ok: true } },
      '/annotations/jobs?active=1': [{ id: 'j1', kind: 'model_download', status: 'running', processed: 30, total: 100 }] })
    await arrive()
    pick(/^On this computer/)
    pick(/^Built-in download/)
    // Started before a reload, and found again.
    expect(await screen.findByText('Downloading model… 30%')).toBeInTheDocument()
    go()
    await waitFor(() => expect(at()).toBe('/add'))
  })

  it('says on the option that the built-in model needs an add-on first', async () => {
    serve({ '/local-llm/status': { extra_installed: false, install_hint: { uvx: 'uvx x' } }, '/annotations/jobs?active=1': [] })
    await arrive()
    pick(/^On this computer/)
    expect(await screen.findByRole('radio', { name: /^Built-in download Needs an add-on and a restart of Unomic first\./ })).toBeInTheDocument()
  })

  it('does not ask when another tab has chosen meanwhile', async () => {
    await open('/welcome')
    server['/config'] = { model_chosen: true }
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
    await waitFor(() => expect(at()).toBe('/add'))
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })

  it('does not offer to go on when the choice was not saved', async () => {
    await arrive()
    mockApi.put.mockRejectedValue(refusal(422, 'Pick one of: none.'))
    pick(/^No AI model/)
    go()
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your choice. Pick one of: none.")
    expect(screen.queryByRole('button', { name: 'Go on anyway' })).not.toBeInTheDocument()
  })

  it('follows what was waiting for the choice', async () => {
    await arrive()
    pick(/^No AI model/)
    go()
    await waitFor(() => expect(at()).toBe('/add'))
    expect(watchJobs).toHaveBeenCalled()
  })

  it('tells Solon, which then answers without a reload', async () => {
    await arrive()
    pick(/^No AI model/)
    go()
    await waitFor(() => expect(at()).toBe('/add'))
    expect(refreshStatus).toHaveBeenCalled()
    expect(refreshStatus.mock.invocationCallOrder[0]).toBeGreaterThan(mockApi.put.mock.invocationCallOrder[0])
  })

  it('tells Solon of a model that has come, and of one that was removed', async () => {
    const status = { extra_installed: true, model_present: false, quant: 'Q4', size: 2.7 * 1024 ** 3, preflight: { ok: true } }
    serve({ '/local-llm/status': status, '/annotations/jobs?active=1': [{ id: 'j1', kind: 'model_download', status: 'running', processed: 30, total: 100 }],
      '/annotations/jobs/j1': { id: 'j1', kind: 'model_download', status: 'completed' } })
    await arrive()
    pick(/^On this computer/)
    pick(/^Built-in download/)
    await screen.findByText('Downloading model… 30%')
    server['/local-llm/status'] = { ...status, model_present: true }
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledTimes(1), { timeout: 3000 })
    fireEvent.click(await screen.findByRole('button', { name: 'Remove model' }))
    await waitFor(() => expect(refreshStatus).toHaveBeenCalledTimes(2))
  })
})

describe('without answering', () => {
  it.each(['/welcome', '/welcome/ai'])('the sample data loads from %s and no choice is stored', async path => {
    await open(path)
    fireEvent.click(await screen.findByRole('button', { name: 'Try it with sample data' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/data/demo'))
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it.each(['/welcome', '/welcome/ai'])('the way back to the sample data is at %s, only when it is loaded', async path => {
    demo.sample = true
    ledger.months = [{ month: '2026-10' }]
    await open(path)
    fireEvent.click(await screen.findByRole('link', { name: 'Back to the sample data' }))
    expect(at()).toBe('/month')
    expect(screen.getByText('the app')).toBeInTheDocument()
  })

  it('there is none without it', async () => {
    await open('/welcome')
    expect(screen.queryByRole('link', { name: 'Back to the sample data' })).not.toBeInTheDocument()
  })

  it('a backup can be restored', async () => {
    await open('/welcome')
    expect(screen.getByRole('link', { name: 'Restore a backup' })).toHaveAttribute('href', '/settings/data')
  })
})
