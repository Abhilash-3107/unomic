import { useEffect, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useModelChosen } from '../contexts/ModelChosenContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import ModelChoice from '../components/ModelChoice.jsx'
import { Button, Field, InlineError, Input, Skeleton } from '../components/ui'
import { couldnt } from '../lib/errors.js'
import { focusTitle } from '../lib/focusTitle.js'
import { useModelForm } from '../lib/useModelForm.js'

const TITLE = 'text-[1.625rem] font-medium leading-tight tracking-[-0.015em] text-balance text-ink outline-none max-nav:text-[1.3125rem]'

// First the name. Both fields can be left empty.
function YourName({ onDone }) {
  const toast = useToast()
  const [name, setName] = useState('')
  // null while it follows the first field.
  const [bankName, setBankName] = useState(null)
  const [saving, setSaving] = useState(false)
  const typed = useRef(false)

  // Someone who comes back finds what they gave.
  useEffect(() => {
    let stale = false
    api.get('/config/you').then(you => {
      if (stale || typed.current) return
      setName(you?.name ?? '')
      if (you?.bank_name) setBankName(you.bank_name)
    }, () => {})
    return () => { stale = true }
  }, [])

  async function submit(event) {
    event.preventDefault()
    if (saving) return
    const you = { name: name.trim(), bank_name: (bankName ?? name).trim() }
    if (you.name || you.bank_name) {
      setSaving(true)
      try {
        await api.put('/config/you', you)
      } catch (e) {
        toast(couldnt('save your name', e), 'error')
      }
    }
    onDone()
  }

  return (
    <form onSubmit={submit}>
      <h1 className={TITLE}>Welcome to Unomic</h1>
      <p className="mt-2 text-muted">Two quick questions first.</p>
      <div className="mt-8 space-y-6">
        <Field label="What should we call you?">
          <Input autoFocus autoComplete="name" maxLength={100} value={name} onChange={e => { typed.current = true; setName(e.target.value) }} />
        </Field>
        <Field label="Your name as your bank prints it" hint="Your full name, as on your statement. It helps us recognise transfers between your own accounts.">
          <Input autoComplete="off" maxLength={100} value={bankName ?? name} onChange={e => { typed.current = true; setBankName(e.target.value) }} />
        </Field>
      </div>
      <div className="mt-8 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={saving}>Continue</Button>
        <Button variant="ghost" onClick={onDone}>Skip</Button>
      </div>
    </form>
  )
}

// What is stored for a choice: only what belongs to it.
function toSave(cfg) {
  const { llm_provider } = cfg
  if (llm_provider === 'openai') {
    return {
      llm_provider, llm_base_url: cfg.llm_base_url, llm_model: cfg.llm_model,
      ...(cfg.llm_api_key && { llm_api_key: cfg.llm_api_key }),
    }
  }
  if (llm_provider !== 'ollama') return { llm_provider }
  return { llm_provider, ollama_url: cfg.ollama_url, ollama_model: cfg.ollama_model }
}

// Then the AI. Nothing is picked for them, and nothing is categorised until they have.
function WhichAi({ onDone }) {
  const { chosen, setChosen } = useModelChosen()
  const watchJobs = useAnnotationJob()?.watchJobs
  const [health, setHealth] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [busy, setBusy] = useState(false)
  // Why the choice cannot be used: {saved, text}. Saved, they can go on all the same.
  const [problem, setProblem] = useState(null)
  const form = useModelForm(() => setProblem(null))
  const { cfg } = form
  // It comes up at the end of a long form, often below the edge of the screen.
  const notice = useRef(null)
  useEffect(() => { if (problem) notice.current?.scrollIntoView?.({ block: 'center' }) }, [problem])

  const start = useRef(null)
  start.current = () => {
    setLoadError(null)
    api.get('/config/llm').then(c => form.load(c, { unchosen: !chosen }), setLoadError)
    api.get('/health').then(setHealth, () => {})
  }
  useEffect(() => { start.current(); focusTitle() }, [])

  async function submit(event) {
    event.preventDefault()
    if (busy || !form.complete()) return
    setBusy(true)
    setProblem(null)
    let saved = false
    try {
      form.stored(await api.put('/config/llm', toSave(cfg)))
      saved = true
      setChosen(true)
      watchJobs?.() // a statement that waited for this starts now
      // A service is asked about a made-up transaction, which also proves the key and the name.
      const found = cfg.llm_provider === 'openai' ? await api.post('/config/llm/test') : await api.get('/config/llm/reach')
      if (found.ok) return onDone()
      setProblem({ saved, text: found.detail })
    } catch (e) {
      setProblem({ saved, text: couldnt(saved ? 'check the model' : 'save your choice', e) })
    }
    setBusy(false)
  }

  return (
    <form onSubmit={submit} noValidate>
      <h1 id="which-ai" tabIndex={-1} className={TITLE}>Which AI should categorise your transactions?</h1>
      <p className="mt-2 text-pretty text-muted">Nothing is categorised until you choose. You can change it later in Settings.</p>
      <div className="mt-6">
        {loadError ? <InlineError what="the choices" error={loadError} onRetry={() => start.current()} />
          : cfg ? <ModelChoice form={form} health={health} labelledBy="which-ai" />
            : <Skeleton lines={3} />}
      </div>
      {problem && (
        <div ref={notice} role="alert" className="mt-6 flex items-start gap-3 rounded-panel border border-negative bg-surface px-4 py-3">
          <AlertCircle size={16} aria-hidden="true" className="mt-1 shrink-0 text-negative" />
          <p className="min-w-0 break-words text-ink">{problem.saved && "This can't be used yet. "}{problem.text}</p>
        </div>
      )}
      <div className="mt-8 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!cfg}>
          {busy ? 'Checking…' : problem ? 'Try again' : 'Continue'}
        </Button>
        {problem?.saved && <Button onClick={onDone}>Go on anyway</Button>}
        <Button variant="ghost" as={Link} to="/welcome">Back</Button>
      </div>
    </form>
  )
}

// The first thing a new user sees: their name, then which AI, then the Add page. It stands
// alone, without the menu: there is nothing to open yet.
export default function Welcome() {
  const navigate = useNavigate()
  const toast = useToast()
  const { step } = useParams()
  const { chosen } = useModelChosen()
  const { months, accounts, reload: reloadLedger } = useLedger()
  const { refresh: refreshDemoData } = useDemoData()
  const { reload: reloadMonths } = useMonthStates()
  const [seeding, setSeeding] = useState(false)
  const [seeded, setSeeded] = useState(false)
  // Chosen on an earlier visit: there is nothing left to ask. Chosen on this one, the page
  // stays to say whether the model answers.
  const first = useRef(null)
  if (first.current === null && chosen !== null) first.current = !chosen

  useEffect(() => {
    const before = document.title
    document.title = 'Welcome - Unomic'
    return () => { document.title = before }
  }, [])

  async function loadSample() {
    setSeeding(true)
    try {
      await api.post('/data/demo')
      refreshDemoData()
      reloadLedger()
      reloadMonths()
      setSeeded(true)
    } catch (e) {
      toast(couldnt('load the sample data', e), 'error')
      setSeeding(false)
    }
  }
  // Once the app knows of the sample: before that it is a new ledger, which opens here.
  useEffect(() => { if (seeded && months.length) navigate('/month', { replace: true }) }, [seeded, months, navigate])

  if (first.current === null) return null
  if (!first.current) return <Navigate to="/month" replace />
  const empty = !seeded && months.length === 0 && accounts.length === 0

  return (
    <main className="h-dvh overflow-y-auto bg-ground text-ink">
      <div className="mx-auto flex min-h-full w-full max-w-xl flex-col px-5 pb-8 pt-8 nav:pt-20">
        <p className="mb-10 font-semibold nav:mb-12">Unomic</p>
        {step === 'ai'
          ? <WhichAi onDone={() => navigate('/add', { replace: true })} />
          : <YourName onDone={() => navigate('/welcome/ai')} />}
        {/* Looking around the sample, or an assistant's statement is in: back to it, unanswered. */}
        {!empty && !seeding && !chosen && (
          <div className="mt-12 border-t border-rule pt-4">
            <Button variant="ghost" className="-ml-4" as={Link} to="/month">Not now</Button>
          </div>
        )}
        {(empty || seeding) && (
          <div className="mt-12 flex flex-wrap gap-x-2 border-t border-rule pt-4">
            <Button variant="ghost" className="-ml-4" onClick={loadSample} loading={seeding}>Try it with sample data</Button>
            <Button variant="ghost" className="max-sm:-ml-4" as={Link} to="/settings/data">Restore a backup</Button>
          </div>
        )}
      </div>
    </main>
  )
}
