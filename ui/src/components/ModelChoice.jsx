import { Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../lib/api.js'
import { useChat } from '../contexts/ChatContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { OLLAMA_ADDRESS, ON_THIS_COMPUTER, PROVIDERS, SERVICES, TYPED } from '../lib/aiModels.js'
import { couldnt } from '../lib/errors.js'
import ChoiceCard from './ChoiceCard.jsx'
import { Button, Field, Input, Select } from './ui'
import { cx } from './ui/cx.js'

const CODE = 'block overflow-x-auto rounded-control border border-border bg-ground px-3 py-2 font-mono text-sm text-ink'

// Local-AI management: shows exactly one of (install hint | download button |
// download progress | ready + remove). The model artifact is managed by
// /api/local-llm; inference switches on via the provider radio above.
function LocalAICard({ status, refresh }) {
  const toast = useToast()
  const { refreshStatus: refreshSolon } = useChat()
  const [job, setJob] = useState(null)

  // A download started before the page was reloaded is still running.
  useEffect(() => {
    let stale = false
    api.get('/annotations/jobs?active=1').then(jobs => {
      const running = jobs.find(j => j.kind === 'model_download')
      if (!stale && running) setJob(now => now ?? { ...running, job_id: running.id })
    }, () => {})
    return () => { stale = true }
  }, [])

  // Poll the download job once a second until it resolves.
  useEffect(() => {
    if (!job || job.status === 'completed' || job.status === 'failed') return undefined
    const t = setInterval(async () => {
      try {
        const j = await api.get(`/annotations/jobs/${job.job_id ?? job.id}`)
        setJob({ ...j, job_id: j.id })
        if (j.status === 'completed') { toast('Local model ready', 'success'); refresh(); refreshSolon() }
        if (j.status === 'failed') { toast("Couldn't finish the download. Use Resume download to try again.", 'error'); refresh() }
      } catch { /* transient poll error; keep trying */ }
    }, 1000)
    return () => clearInterval(t)
  }, [job, toast, refresh, refreshSolon])

  async function startDownload() {
    try {
      const j = await api.post('/local-llm/download', {})
      setJob(j)
    } catch (e) {
      toast(couldnt('start the download', e), 'error', 8000)
    }
  }

  async function cancelDownload() {
    try { await api.post('/local-llm/download/cancel') } catch { /* job resolves via poll */ }
  }

  async function removeModel() {
    try {
      await api.delete('/local-llm/model')
      toast('Model removed', 'info')
      refresh()
      refreshSolon()
    } catch (e) {
      toast(couldnt('remove', e), 'error')
    }
  }

  if (!status) return <p className="text-sm text-muted">Checking the model on this computer…</p>

  const downloading = job && (job.status === 'queued' || job.status === 'running')
  const pct = downloading && job.total ? Math.round((job.processed / job.total) * 100) : 0

  return (
    <div className="space-y-3 rounded-control bg-raised px-4 py-3">
      {!status.extra_installed ? (
        <>
          <p className="text-sm text-ink">The local-llm add-on isn't installed.</p>
          <p className="text-sm text-muted">Restart the app with it included:</p>
          <code className={CODE}>{status.install_hint.uvx}</code>
        </>
      ) : downloading ? (
        <>
          <div className="flex items-center justify-between gap-3">
            <p className="num text-sm text-ink">Downloading model… {pct}%</p>
            <Button size="sm" variant="ghost" onClick={cancelDownload}>Cancel</Button>
          </div>
          <div
            role="progressbar"
            aria-label="Downloading the model"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
            className="h-1.5 overflow-hidden rounded-full bg-active"
          >
            <div className="h-full bg-accent transition-[width] duration-slow" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-sm text-muted">
            Safe to keep using the app. If the download is interrupted, it resumes where it left off.
          </p>
        </>
      ) : status.model_present ? (
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm text-ink">
            Model ready <span className="text-sm text-muted">({status.quant}, {(status.size / 1024 ** 3).toFixed(1)}GB on disk)</span>
          </p>
          <Button size="sm" variant="ghost" onClick={removeModel}>Remove model</Button>
        </div>
      ) : (
        <>
          {!status.preflight.ok && (
            <p className="text-sm text-warning">{status.preflight.problems.join(' ')}</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={startDownload}>
              {status.download_partial ? 'Resume download' : 'Enable local AI'}
            </Button>
            <span className="text-sm text-muted">
              Downloads {(status.size / 1024 ** 3).toFixed(1)}GB once, into your app data folder.
            </span>
          </div>
        </>
      )}
    </div>
  )
}

// Which AI, and what it needs: the choices and the key, for Settings and the first run.
// `form` is useModelForm's. `labelledBy` is the id of the heading that asks the question.
export default function ModelChoice({ form, health, labelledBy }) {
  const { cfg, saved, choice, provider, service, serviceId, typed, keySaved, refused, errorFor, set, choose, pickService, pickModel } = form
  const [addressOpened, setAddressOpened] = useState(false)
  // The usual Ollama address is nothing to read; another one, or an Ollama that does not
  // answer, is when the address matters.
  const showAddress = addressOpened
    || (!!saved.ollama_url && saved.ollama_url !== OLLAMA_ADDRESS)
    || health?.ollama === 'unavailable'
  // Whether the built-in model can run here at all is said on its option.
  const [local, setLocal] = useState(null)
  const readLocal = useCallback(() => api.get('/local-llm/status').then(setLocal, () => {}), [])
  const computer = choice === 'computer'
  useEffect(() => { if (computer) readLocal() }, [computer, readLocal])

  const group = useRef(null)
  useEffect(() => {
    if (!refused) return
    const find = selector => group.current.querySelector(selector)
    const first = find('[data-unanswered] input[type=radio]') ?? find('[aria-invalid="true"]')
    first?.focus()
  }, [refused])

  return (
    <div ref={group} role="group" data-unanswered={errorFor('choice') ? '' : undefined} aria-labelledby={labelledBy} aria-describedby={errorFor('choice') && 'choice-error'}>
      {PROVIDERS.map(p => {
        const here = p.id === 'computer'
        const checked = choice === p.id
        return (
          <Fragment key={p.id}>
            <ChoiceCard
              name="provider"
              checked={checked}
              onChange={() => choose(p.id)}
              title={p.label}
            >
              {p.hint}
            </ChoiceCard>
            {checked && p.id === 'openai' && (
              <div className="border-b border-rule pb-4 pl-7 pt-3">
                <div className="max-w-xl space-y-4">
                  <div>
                    <div role="group" data-unanswered={errorFor('service') ? '' : undefined} aria-labelledby="service-title" aria-describedby={errorFor('service') && 'service-error'}>
                      <p id="service-title" className="mb-1.5 text-sm font-medium text-ink">Provider</p>
                      <div className="flex flex-wrap gap-2">
                        {SERVICES.map(s => (
                          <label
                            key={s.id}
                            className={cx(
                              'inline-flex min-h-9 cursor-pointer items-center rounded-control border px-4 text-base transition-colors duration-base pointer-coarse:min-h-11',
                              'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
                              serviceId === s.id ? 'border-accent bg-active font-medium text-ink' : 'border-border text-ink hover:bg-hover',
                            )}
                          >
                            <input type="radio" name="service" checked={serviceId === s.id} onChange={() => pickService(s.id)} className="sr-only" />
                            {s.name}
                          </label>
                        ))}
                      </div>
                    </div>
                    {errorFor('service') && <p id="service-error" role="alert" className="mt-1.5 text-sm text-negative">{errorFor('service')}</p>}
                  </div>
                  {service && (
                    <>
                      <div className="space-y-1.5">
                        <Field
                          label="API key"
                          hint={keySaved ? 'A key is saved. Leave this blank to keep it.'
                            : saved?.llm_api_key_set ? 'The saved key belongs to another service. Saving this one removes it.'
                            : undefined}
                          error={errorFor('key')}
                        >
                          <Input
                            type="password"
                            autoComplete="off"
                            value={cfg.llm_api_key ?? ''}
                            onChange={e => set('llm_api_key', e.target.value)}
                            placeholder={keySaved ? '••••••••' : service.keyLooks}
                          />
                        </Field>
                        {service.keys && !keySaved && (
                          <p className="text-sm text-muted">
                            <a href={service.keys} target="_blank" rel="noreferrer" className="text-accent underline underline-offset-2">Get a key from {service.company}</a>
                          </p>
                        )}
                      </div>
                      {service.models.length > 0 && (
                        <Field label="Model">
                          <Select value={typed ? TYPED : cfg.llm_model} onChange={e => pickModel(e.target.value)}>
                            {service.models.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
                            <option value={TYPED}>Type a model name…</option>
                          </Select>
                        </Field>
                      )}
                      {typed && (
                        <Field label="Model name" hint="Exactly as the service writes it." error={errorFor('model')}>
                          <Input value={cfg.llm_model ?? ''} onChange={e => set('llm_model', e.target.value)} />
                        </Field>
                      )}
                      <Field
                        label="Endpoint"
                        hint={service.address
                          ? 'Filled in for you. Change it only if you use your own.'
                          : 'The address of any OpenAI-compatible service, such as OpenRouter or LM Studio.'}
                        error={errorFor('address')}
                      >
                        <Input
                          value={cfg.llm_base_url ?? ''}
                          onChange={e => set('llm_base_url', e.target.value)}
                          placeholder={service.address ?? 'https://openrouter.ai/api/v1'}
                        />
                      </Field>
                    </>
                  )}
                </div>
              </div>
            )}
            {here && checked && (
              <div className="border-b border-rule pb-3 pl-7">
                <div role="group" aria-label="On this computer">
                  {ON_THIS_COMPUTER.map(kind => (
                    <ChoiceCard
                      key={kind.id}
                      name="on_this_computer"
                      checked={provider === kind.id}
                      onChange={() => set('llm_provider', kind.id)}
                      title={kind.label}
                    >
                      {local?.extra_installed === false && kind.needsAddOn ? kind.needsAddOn : kind.hint}
                    </ChoiceCard>
                  ))}
                </div>
                {provider === 'ollama' && (
                  <div className="mt-3 max-w-xl space-y-3">
                    <Field label="Model">
                      <Input value={cfg.ollama_model ?? ''} onChange={e => set('ollama_model', e.target.value)} placeholder="qwen3.5:4b" />
                    </Field>
                    {showAddress ? (
                      <Field label="Ollama address">
                        <Input autoFocus={addressOpened} value={cfg.ollama_url ?? ''} onChange={e => set('ollama_url', e.target.value)} placeholder={OLLAMA_ADDRESS} />
                      </Field>
                    ) : (
                      <Button size="sm" variant="ghost" className="-ml-3" onClick={() => setAddressOpened(true)}>Change the Ollama address</Button>
                    )}
                  </div>
                )}
                {provider === 'local' && <div className="mt-3 max-w-xl"><LocalAICard status={local} refresh={readLocal} /></div>}
              </div>
            )}
          </Fragment>
        )
      })}
      {errorFor('choice') && <p id="choice-error" role="alert" className="mt-3 text-sm text-negative">{errorFor('choice')}</p>}
    </div>
  )
}
