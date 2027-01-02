import { useEffect, useRef, useState } from 'react'
import { AlertCircle } from 'lucide-react'
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useChat } from '../contexts/ChatContext.jsx'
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
  const kept = useRef(false) // a name was given before, so an empty one takes it away

  // Someone who comes back finds what they gave.
  useEffect(() => {
    let stale = false
    api.get('/config/you').then(you => {
      kept.current = !!(you?.name || you?.bank_name)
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
    if (you.name || you.bank_name || kept.current) {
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
      <div className="mt-8 space-y-6">
        <Field label="What should we call you?">
          <Input autoFocus autoComplete="name" maxLength={80} value={name} onChange={e => { typed.current = true; setName(e.target.value) }} />
        </Field>
        <Field label="Your name as your bank prints it" hint="Your full name, as on your statement. It helps us recognise transfers between your own accounts.">
          <Input autoComplete="off" maxLength={80} value={bankName ?? name} onChange={e => { typed.current = true; setBankName(e.target.value) }} />
        </Field>
      </div>
      <div className="mt-8 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={saving}>Continue</Button>
        <Button variant="ghost" onClick={onDone}>Skip</Button>
      </div>
    </form>
  )
}

// The server gives up after about 20 seconds; this is for a service that keeps the line open.
const CHECK_LIMIT_MS = 25_000
async function inTime(answer) {
  let timer
  const late = new Promise(resolve => {
    timer = setTimeout(resolve, CHECK_LIMIT_MS, { ok: false, detail: "Couldn't reach the model: it took too long to answer." })
  })
  try {
    return await Promise.race([answer, late])
  } finally {
    clearTimeout(timer)
  }
}

// Then the AI. Nothing is picked for them, and nothing is categorised until they have.
// `stopped`: they took another way on, so a check under way stores nothing.
function WhichAi({ stopped }) {
  const { setChosen } = useModelChosen()
  const { refreshStatus: refreshSolon } = useChat()
  const watchJobs = useAnnotationJob()?.watchJobs
  const [health, setHealth] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [storing, setStoring] = useState(false)
  // Why it cannot be used: {text, goOn}. goOn: they can store the choice all the same.
  const [problem, setProblem] = useState(null)
  // The check under way. Any edit, another choice, Back or leaving makes it an old one, and
  // an old one stores nothing and says nothing.
  const check = useRef(0)
  const turnAway = () => {
    check.current += 1
    setBusy(false)
    setProblem(null)
  }
  const form = useModelForm(turnAway)
  useEffect(() => () => { check.current += 1 }, [])
  useEffect(() => { if (stopped) { check.current += 1; setBusy(false) } }, [stopped])
  const { cfg } = form
  // It comes up at the end of a long form, often below the edge of the screen.
  const notice = useRef(null)
  useEffect(() => { if (problem) notice.current?.scrollIntoView?.({ block: 'center' }) }, [problem])

  const start = useRef(null)
  start.current = () => {
    setLoadError(null)
    // It may have been chosen since this tab was opened, in another one: then it is not asked.
    Promise.all([api.get('/config'), api.get('/config/llm')]).then(([flags, stored]) => {
      if (flags?.model_chosen) setChosen(true)
      else form.load(stored, { unchosen: true })
    }).catch(setLoadError)
    api.get('/health').then(setHealth, () => {})
  }
  useEffect(() => { start.current(); focusTitle() }, [])

  async function submit(event) {
    event.preventDefault()
    if (busy || !form.complete()) return
    const mine = ++check.current
    setBusy(true)
    setProblem(null)
    try {
      // Tried as it is typed: storing the choice starts what waited for it, and with a wrong
      // key that would be categorised by rules only.
      const found = form.provider === 'none' ? { ok: true } : await inTime(api.post('/config/llm/test', form.values()))
      if (mine !== check.current) return
      if (found.ok) return await store(mine)
      setProblem({ text: `This can't be used yet. ${found.detail}`, goOn: !found.key_refused })
    } catch (e) {
      if (mine !== check.current) return
      setProblem({ text: couldnt('check the model', e) })
    }
    setBusy(false)
  }

  // `form` is as it was when this check began: an edit since would have ended it.
  async function store(mine = ++check.current) {
    setBusy(true)
    try {
      // Another tab may have chosen since this one opened: what it chose stays.
      const flags = await api.get('/config')
      if (mine !== check.current) return
      if (!flags?.model_chosen) {
        setStoring(true) // from here it cannot be taken back, so nothing can be changed
        await api.put('/config/llm', form.values())
        watchJobs?.() // a statement that waited for this starts now
      }
      refreshSolon()
      setChosen(true) // which leads on to the Add page
    } catch (e) {
      if (mine !== check.current) return
      setProblem({ text: couldnt('save your choice', e) })
      setStoring(false)
      setBusy(false)
    }
  }

  return (
    <form onSubmit={submit} noValidate>
      <h1 id="which-ai" tabIndex={-1} className={TITLE}>Which AI should categorise your transactions?</h1>
      <p className="mt-2 text-pretty text-muted">Nothing is categorised until you choose. You can change it later in Settings.</p>
      <div className="mt-6">
        {loadError ? <InlineError what="the choices" error={loadError} onRetry={() => start.current()} />
          : cfg ? <fieldset disabled={storing} className="min-w-0"><ModelChoice form={form} health={health} labelledBy="which-ai" /></fieldset>
            : <Skeleton lines={3} />}
      </div>
      {problem && (
        <div ref={notice} role="alert" className="mt-6 flex items-start gap-3 rounded-panel border border-negative bg-surface px-4 py-3">
          <AlertCircle size={16} aria-hidden="true" className="mt-1 shrink-0 text-negative" />
          <div className="min-w-0 space-y-2 break-words text-ink">
            <p>{problem.text}</p>
            {problem.goOn && <p>If you go on now, a statement added before it works is categorised by rules only.</p>}
          </div>
        </div>
      )}
      <div className="mt-8 flex flex-wrap gap-2">
        <Button type="submit" variant="primary" loading={busy} disabled={!cfg}>
          {busy ? 'Checking…' : problem ? 'Try again' : 'Continue'}
        </Button>
        {problem?.goOn && <Button onClick={() => store()} disabled={busy}>Go on anyway</Button>}
        {storing ? <Button variant="ghost" disabled>Back</Button> : <Button variant="ghost" as={Link} to="/welcome">Back</Button>}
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
  const { sample, refresh: refreshDemoData } = useDemoData()
  const { reload: reloadMonths } = useMonthStates()
  const [seeding, setSeeding] = useState(false)
  const [seeded, setSeeded] = useState(false)

  useEffect(() => {
    const before = document.title
    document.title = 'Welcome - Unomic'
    return () => { document.title = before }
  }, [])

  async function loadSample() {
    setSeeding(true)
    try {
      await api.post('/data/demo')
      reloadLedger()
      reloadMonths()
      await refreshDemoData() // what lets them past the first run (FirstRunGate)
      setSeeded(true)
    } catch (e) {
      toast(couldnt('load the sample data', e), 'error')
      setSeeding(false)
    }
  }
  // Once the app knows of the sample: before that it is a new ledger, which opens here.
  useEffect(() => { if (seeded && months.length) navigate('/month', { replace: true }) }, [seeded, months, navigate])

  if (chosen === null) return null
  // Nothing is left to ask: on to the first statement, or to the app for who came by a link.
  if (chosen) return <Navigate to={step === 'ai' ? '/add' : '/month'} replace />
  const empty = !seeded && months.length === 0 && accounts.length === 0

  return (
    <main className="h-dvh overflow-y-auto bg-ground text-ink">
      <div className="mx-auto flex min-h-full w-full max-w-xl flex-col px-5 pb-8 pt-8 nav:pt-20">
        <p className="mb-10 font-semibold nav:mb-12">Unomic</p>
        {step === 'ai'
          ? <WhichAi stopped={seeding} />
          : <YourName onDone={() => navigate('/welcome/ai')} />}
        {sample && !seeding && (
          <div className="mt-12 border-t border-rule pt-4">
            <Button variant="ghost" className="-ml-4" as={Link} to="/month">Back to the sample data</Button>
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
