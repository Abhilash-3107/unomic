import { useCallback, useEffect, useRef, useState } from 'react'
import { CheckCircle2, XCircle, Plug, ChevronDown } from 'lucide-react'
import { Link } from 'react-router-dom'
import { api } from '../lib/api.js'
import { useToast } from '../contexts/ToastContext.jsx'
import ChoiceCard from './ChoiceCard.jsx'
import ModelChoice from './ModelChoice.jsx'
import { Button, InlineError, Skeleton } from './ui'
import { cx } from './ui/cx.js'
import { count } from '../lib/plural.js'
import { modelIn, serviceOf } from '../lib/aiModels.js'
import { useModelForm } from '../lib/useModelForm.js'
import { couldnt } from '../lib/errors.js'
import { useChat } from '../contexts/ChatContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useModelChosen } from '../contexts/ModelChosenContext.jsx'

// How transactions are matched with ones you have already categorised. Developer detail,
// so it lives under Advanced.
const MATCH_PROVIDERS = [
  { id: 'local', label: 'Built-in', hint: 'Runs inside the app - nothing to install. Downloads a small model (~100MB) the first time.' },
  { id: 'ollama', label: 'Ollama', hint: 'Uses the nomic-embed-text model in your local Ollama.' },
  { id: 'none', label: 'Off', hint: 'Similar transactions are not matched. Your rules still work.' },
]

// A sentence on what is sorting payments right now, from the saved settings
// and what the server can reach. Plain words first; the controls come after it.
function AiStatus({ saved, health, reach }) {
  let ok = false
  let text = null
  if (saved.llm_provider === 'none') {
    text = health?.ai_message || 'Only your rules and remembered payees are categorising. Add an AI model for the rest.'
  } else if (saved.llm_provider === 'ollama') {
    if (!reach) return null
    ok = reach.ok
    const model = saved.ollama_model || 'your Ollama model'
    text = ok
      ? `Categorising uses ${model} through Ollama on your computer. It is reachable.`
      : `${model} can't be used right now, so only your rules and remembered payees are categorising. ${reach.detail}`
  } else if (saved.llm_provider === 'local') {
    if (!reach) return null
    ok = reach.ok && !reach.downloading
    text = reach.downloading ? 'The model on this computer is downloading. Your statement is categorised when it is ready.'
      : ok ? 'Categorising uses the model on this computer.'
      : "The model on this computer isn't ready yet, so only your rules and remembered payees are categorising."
  } else if (serviceOf(saved)?.company) {
    const service = serviceOf(saved)
    const model = modelIn(service, saved.llm_model)?.label ?? saved.llm_model
    text = saved.llm_api_key_set
      ? `Categorising uses ${model} from ${service.company}. Use Test connection to check that it works.`
      : `${model} needs your ${service.company} API key. Until then, only your rules and remembered payees are categorising.`
  } else {
    text = `Categorising uses ${saved.llm_model || 'your model'} from your own service. Use Test connection to check that it works.`
  }
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-control bg-raised px-4 py-3 text-sm text-ink"
    >
      <span
        aria-hidden="true"
        className={cx('mt-1.5 size-2 shrink-0 rounded-full', ok ? 'bg-positive' : 'bg-warning')}
      />
      <span>{text}</span>
    </p>
  )
}

// How many categorised transactions are ready to match against, and the one way to get
// the rest ready. Only categorised ones count: they are the ones that serve as
// examples. Update now is there only when something is missing, and says why
// when it can't run (matching off or unreachable, or a job holding the line).
function MatchingCoverage({ health, reloadKey }) {
  const toast = useToast()
  const jobActive = !!useAnnotationJob()?.job
  const [coverage, setCoverage] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    setError(null)
    return api.get('/embeddings/coverage').then(setCoverage).catch(setError)
  }, [])
  // Again whenever the provider is saved or a job ends: both change the numbers.
  useEffect(() => { load() }, [load, reloadKey, jobActive])

  async function update() {
    setBusy(true)
    try {
      const result = await api.post('/embeddings/generate', {})
      toast(result.embedded ? `${count(result.embedded, 'more transaction')} ready to match` : 'Nothing new to match', 'success')
    } catch (e) {
      toast(couldnt('update matching', e), 'error')
    } finally {
      setBusy(false)
      await load()
    }
  }

  if (error) return <InlineError what="the matching status" error={error} onRetry={load} compact />
  if (coverage == null) return <p className="text-sm text-muted">Loading…</p>
  if (coverage.total === 0) return <p className="text-sm text-muted">No categorised transactions to match yet. Add a statement first.</p>

  const missing = coverage.ready < coverage.total
  const blocked = coverage.unavailable
    || (health?.embeddings === 'unavailable' ? "Ollama isn't reachable right now." : null)
    || (jobActive ? 'Unomic is busy categorising. Try again when it finishes.' : null)
  return (
    <div>
      <p className="num text-sm text-ink">
        {coverage.ready} of {count(coverage.total, 'transaction')} ready to match
      </p>
      {missing && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
          <Button
            size="sm"
            onClick={update}
            disabled={busy || !!blocked}
            aria-describedby={blocked ? 'update-now-reason' : undefined}
          >
            {busy ? 'Updating…' : 'Update now'}
          </Button>
          {blocked && <span id="update-now-reason" className="text-sm text-muted">{blocked}</span>}
        </div>
      )}
    </div>
  )
}

// Settings › Categorising: which AI categorises your transactions, in plain words first,
// then the provider choice (bring your own model: provider, endpoint, model,
// key) with a test-connection button. What the machinery does behind it sits
// under Advanced.
//
// The first choice is made on the first-run page, which tries it before it is stored: until
// then this only leads there.
export default function ModelSettings() {
  const { chosen } = useModelChosen()
  if (chosen === null) return <Skeleton lines={3} />
  if (chosen) return <ModelForm />
  return (
    <section aria-labelledby="ai-model-title">
      <h2 id="ai-model-title" className="mb-1 text-base font-medium text-ink">Which AI does the categorising</h2>
      <p className="mb-3 text-sm text-muted">Nothing is categorised until you choose.</p>
      <Button variant="primary" as={Link} to="/welcome/ai">Choose which AI to use</Button>
    </section>
  )
}

function ModelForm() {
  const toast = useToast()
  const { refreshStatus: refreshSolon } = useChat()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState(null)
  const [health, setHealth] = useState(null)
  // Whether the saved model can be used, as the Add page says it.
  const [reach, setReach] = useState(null)
  const [advanced, setAdvanced] = useState(false)
  // `saved` is what is stored, which the status sentence describes; `cfg` also holds what
  // is typed but not saved yet.
  const form = useModelForm(() => setResult(null))
  const { cfg, saved, set } = form
  const start = useRef(null)
  start.current = form.load
  // Missing field (older server) or health not loaded yet: assume available.
  const builtinAvailable = health?.local_embeddings_available !== false

  const [loadError, setLoadError] = useState(null)
  const loadConfig = useCallback(() => {
    setLoadError(null)
    api.get('/config/llm')
      .then(c => start.current(c))
      .catch(setLoadError)
      .finally(() => setLoading(false))
    api.get('/health').then(setHealth).catch(() => {})
  }, [])
  useEffect(() => { loadConfig() }, [loadConfig])

  // Asked again after each save, and when a job ends: a download is one. A service's own
  // model is not asked for here, as Test connection does that.
  const jobActive = !!useAnnotationJob()?.job
  useEffect(() => {
    if (!['ollama', 'local'].includes(saved?.llm_provider)) return undefined
    let stale = false
    api.get('/config/llm/reach').then(r => { if (!stale) setReach(r) }, () => {})
    return () => { stale = true }
  }, [saved, jobActive])

  // Resolves true once the config is persisted; false when the save failed
  // (already toasted), so callers that depend on it can stop.
  async function save() {
    if (!form.complete()) return false
    setSaving(true)
    try {
      const payload = {
        llm_provider: cfg.llm_provider,
        ollama_url: cfg.ollama_url,
        ollama_model: cfg.ollama_model,
        llm_base_url: cfg.llm_base_url,
        llm_model: cfg.llm_model,
        embedding_provider: cfg.embedding_provider,
      }
      // Only send the key when the user typed a new one (blank = keep existing).
      if (cfg.llm_api_key) payload.llm_api_key = cfg.llm_api_key
      const updated = await api.put('/config/llm', payload)
      form.stored(updated)
      api.get('/health').then(setHealth).catch(() => {})
      refreshSolon() // it may be open beside this page
      toast('AI settings saved', 'success')
      // Matching a different way means every transaction must be
      // matched again before matching works. Start it right away, in the
      // background; matching (not the app) is paused while it runs.
      if (updated.embedding_model_changed) {
        try {
          await api.post('/embeddings/reembed')
          toast('Updating matching in the background. Similar transactions can be matched again when it finishes.', 'info', 8000)
        } catch (e) {
          toast(couldnt('start updating matching', e), 'error')
        }
      }
      return true
    } catch (e) {
      toast(couldnt('save', e), 'error')
      return false
    } finally {
      setSaving(false)
    }
  }

  async function test() {
    setTesting(true)
    setResult(null)
    try {
      // Test hits the *saved* config, so persist first. If that failed, a probe
      // would validate the previous config and could show a misleading green.
      if (!(await save())) {
        setResult({ ok: false, detail: 'Settings were not saved, so nothing was tested.' })
        return
      }
      const r = await api.post('/config/llm/test')
      setResult(r)
    } catch (e) {
      setResult({ ok: false, detail: couldnt('test the connection', e) })
    } finally {
      setTesting(false)
    }
  }

  if (loadError) return <InlineError what="your model settings" error={loadError} onRetry={loadConfig} />
  if (loading || !cfg) return <Skeleton lines={3} />

  const provider = cfg.llm_provider
  // One filled button on the screen, and only when there is something to save.
  const dirty = !!cfg.llm_api_key || Object.keys(saved ?? {}).some(key => key !== 'llm_api_key' && cfg[key] !== saved[key])

  return (
    <div className="space-y-6">
      <section aria-labelledby="ai-model-title">
        <h2 id="ai-model-title" className="mb-1 text-base font-medium text-ink">Which AI does the categorising</h2>
        <p className="mb-3 max-w-xl text-sm text-muted">
          Your rules and remembered payees categorise what they can. A model, if you connect
          one, takes the rest. A new choice is used for statements you add from now on.
        </p>
        {saved && <div className="mb-3"><AiStatus saved={saved} health={health} reach={reach} /></div>}
        <ModelChoice form={form} health={health} labelledBy="ai-model-title" />
      </section>

      {/* Advanced: the machinery behind sorting. */}
      <div className="rounded-panel border border-border">
        <button
          type="button"
          onClick={() => setAdvanced(a => !a)}
          aria-expanded={advanced}
          aria-controls="advanced-model-settings"
          className="flex w-full items-center justify-between rounded-panel px-4 py-3 text-sm text-ink transition-colors duration-base hover:bg-hover pointer-coarse:min-h-11"
        >
          Advanced
          <ChevronDown size={16} aria-hidden="true" className={cx('text-muted transition-transform duration-base', advanced && 'rotate-180')} />
        </button>
        {advanced && (
          <div id="advanced-model-settings" className="space-y-5 border-t border-border px-4 py-4">
            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">Matching similar transactions</h3>
              <p className="text-sm text-muted">
                Unomic compares a new transaction with ones you already categorised, so it
                can categorise similar ones on its own.
              </p>
            </div>

            {health && !health.ai_message && health.embeddings === 'unavailable' && (
              <p className="rounded-control border border-border bg-surface px-3 py-2 text-sm text-muted">
                {health.embedding_provider === 'local'
                  ? <>Matching similar transactions is paused: the built-in matcher isn't available on
                      this Python version. Switch to Ollama below, or run{' '}
                      <code className="font-mono text-ink">uvx --python 3.14 finance-copilot</code>.</>
                  : builtinAvailable
                    ? <>Matching similar transactions is paused because Ollama isn't reachable. Switch
                        to Built-in below to run it inside the app instead.</>
                    : <>Matching similar transactions is paused because Ollama isn't reachable.</>}
              </p>
            )}

            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">How transactions are matched</h3>
              <p className="mb-2 text-sm text-muted">
                Changing this updates matching for every transaction. It runs in the background
                and matching pauses until it's done.
              </p>
              <div>
                {MATCH_PROVIDERS.map(p => {
                  const disabled = p.id === 'local' && !builtinAvailable
                  return (
                    <ChoiceCard
                      key={p.id}
                      name="embedding_provider"
                      checked={cfg.embedding_provider === p.id}
                      disabled={disabled}
                      onChange={() => set('embedding_provider', p.id)}
                      title={p.label}
                    >
                      {disabled
                        ? <>Not available on this Python version. Run <code className="font-mono text-ink">uvx --python 3.14 finance-copilot</code> to use it.</>
                        : p.hint}
                    </ChoiceCard>
                  )
                })}
              </div>
            </div>

            <div>
              <h3 className="mb-1 text-sm font-medium text-ink">Ready to match</h3>
              <MatchingCoverage health={health} reloadKey={saved?.embedding_provider} />
            </div>
          </div>
        )}
      </div>

      {/* Test result banner */}
      {result && (
        <div
          role={result.ok ? 'status' : 'alert'}
          className={cx(
            'flex items-start gap-2 rounded-panel border bg-surface px-3 py-2.5 text-sm',
            result.ok ? 'border-positive text-positive' : 'border-negative text-negative',
          )}
        >
          {result.ok ? <CheckCircle2 size={16} aria-hidden="true" className="mt-0.5 shrink-0" /> : <XCircle size={16} aria-hidden="true" className="mt-0.5 shrink-0" />}
          <span>{result.detail}</span>
        </div>
      )}

      <div className="flex flex-wrap gap-3 pt-1">
        <Button variant={dirty ? 'primary' : 'secondary'} onClick={save} loading={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
        <Button icon={Plug} onClick={test} loading={testing} disabled={provider === 'none'}>
          {testing ? 'Testing…' : 'Test connection'}
        </Button>
      </div>
    </div>
  )
}
