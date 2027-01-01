import { describe, it, expect, beforeEach, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Route, Routes, useLocation } from 'react-router-dom'
import { MemoryRouter } from '../test/router.jsx'

const { mockApi, toast, ledger, watchJobs } = vi.hoisted(() => ({
  watchJobs: vi.fn(),
  mockApi: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
  toast: vi.fn(),
  ledger: { months: [], accounts: [], loading: false, error: null, reload: vi.fn() },
}))
vi.mock('../lib/api.js', () => ({ api: mockApi }))
vi.mock('../contexts/ToastContext.jsx', () => ({ useToast: () => toast }))
vi.mock('../contexts/LedgerContext.jsx', () => ({ useLedger: () => ledger }))
vi.mock('../contexts/MonthStatesContext.jsx', () => ({ useMonthStates: () => ({ reload: vi.fn() }) }))
vi.mock('../contexts/DemoDataContext.jsx', () => ({ useDemoData: () => ({ refresh: vi.fn() }) }))

vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => ({ job: null, watchJobs }) }))

import FirstRunGate from '../components/FirstRunGate.jsx'
import WaitingForChoice from '../components/WaitingForChoice.jsx'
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
  Object.assign(ledger, { months: [], accounts: [], loading: false, error: null })
  serve()
})

describe('who is sent to the first run', () => {
  it.each(['/', '/month', '/add'])('a new ledger opened at %s', async path => {
    await open(path)
    await waitFor(() => expect(at()).toBe('/welcome'))
  })

  it.each(['/settings/data', '/people', '/check'])('nobody from %s, so a backup can be restored', async path => {
    await open(path)
    expect(screen.getByText('the app')).toBeInTheDocument()
    expect(at()).toBe(path)
  })

  const STAYS = [
    ['a choice was made, whatever the ledger holds', () => serve({ '/config': { model_chosen: true } })],
    ['the server does not say', () => serve({ '/config': {} })],
    ['the server does not answer', () => serve({ '/config': new Error('down') })],
    ['there are transactions', () => { ledger.months = [{ month: '2026-10' }] }],
    ['there is an account', () => { ledger.accounts = [{ id: 'a' }] }],
    ['the ledger could not be read', () => { ledger.error = new Error('down') }],
  ]
  it.each(STAYS)('nobody when %s', async (_, given) => {
    given()
    await open('/month')
    expect(await screen.findByText('the app')).toBeInTheDocument()
    expect(at()).toBe('/month')
  })

  it('a statement to be added is, whatever the ledger holds, until a choice is made', async () => {
    ledger.months = [{ month: '2026-10' }]
    await open('/add')
    await waitFor(() => expect(at()).toBe('/welcome'))
    fireEvent.click(screen.getByRole('link', { name: 'Not now' }))
    expect(at()).toBe('/month')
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
    serve({ '/config/you': refusal(404, 'Not found') })
    mockApi.put.mockRejectedValueOnce(refusal(404, 'Not found'))
    await open('/welcome')
    fireEvent.change(field('What should we call you?'), { target: { value: 'Tara' } })
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }))
    await waitFor(() => expect(at()).toBe('/welcome/ai'))
    await screen.findByRole('radio', { name: /^No AI model/ })
    expect(toast).toHaveBeenCalledWith("Couldn't save your name. Not found", 'error')
  })

  it('shows what was given before', async () => {
    serve({ '/config/you': { name: 'Tara', bank_name: 'TARA EXAMPLE' } })
    await open('/welcome')
    await waitFor(() => expect(field('What should we call you?')).toHaveValue('Tara'))
    expect(field('Your name as your bank prints it')).toHaveValue('TARA EXAMPLE')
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

  it('needs the key of a cloud hosted model, then tries it', async () => {
    await arrive()
    pick(/^Use your own API key/)
    fireEvent.click(screen.getByRole('radio', { name: 'GPT' }))
    go()
    expect(screen.getByText('Enter your OpenAI API key.')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'sk-made-up' } })
    go()
    await waitFor(() => expect(at()).toBe('/add'))
    expect(mockApi.put).toHaveBeenCalledWith('/config/llm', {
      llm_provider: 'openai', llm_base_url: 'https://api.openai.com/v1', llm_model: 'gpt-6-luna', llm_api_key: 'sk-made-up',
    })
    expect(mockApi.post).toHaveBeenCalledWith('/config/llm/test')
  })

  it('says on the page that a model cannot be used, and lets them fix it or go on', async () => {
    serve({ '/config/llm/reach': { ok: false, detail: "Ollama isn't running. Open it, then try again." } })
    await arrive()
    pick(/^On this computer/)
    go()
    expect(await screen.findByRole('alert')).toHaveTextContent("This can't be used yet. Ollama isn't running.")
    expect(at()).toBe('/welcome/ai')
    go('Try again')
    await waitFor(() => expect(mockApi.put).toHaveBeenCalledTimes(2))
    fireEvent.click(await screen.findByRole('button', { name: 'Go on anyway' }))
    expect(at()).toBe('/add')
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
})

describe('a statement that waits for the choice', () => {
  const jobs = [{ kind: 'annotate', status: 'queued' }, { kind: 'annotate', status: 'completed' }]
  const show = () => render(
    <ModelChosenProvider><MemoryRouter><WaitingForChoice /></MemoryRouter></ModelChosenProvider>,
  )

  it('is said, with the way to choose', async () => {
    serve({ '/annotations/jobs': jobs })
    show()
    expect(await screen.findByRole('status')).toHaveTextContent('Your statement is waiting to be categorised until you choose which AI to use.')
    expect(screen.getByRole('link', { name: 'Choose' })).toHaveAttribute('href', '/welcome/ai')
  })

  it('is not said once chosen', async () => {
    serve({ '/annotations/jobs': jobs, '/config': { model_chosen: true } })
    show()
    await waitFor(() => expect(mockApi.get).toHaveBeenCalledWith('/config'))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(mockApi.get).not.toHaveBeenCalledWith('/annotations/jobs')
  })
})

describe('without answering', () => {
  it.each(['/welcome', '/welcome/ai'])('the sample data loads from %s and no choice is stored', async path => {
    await open(path)
    fireEvent.click(await screen.findByRole('button', { name: 'Try it with sample data' }))
    await waitFor(() => expect(mockApi.post).toHaveBeenCalledWith('/data/demo'))
    expect(mockApi.put).not.toHaveBeenCalled()
  })

  it('a backup can be restored', async () => {
    await open('/welcome')
    expect(screen.getByRole('link', { name: 'Restore a backup' })).toHaveAttribute('href', '/settings/data')
  })
})
