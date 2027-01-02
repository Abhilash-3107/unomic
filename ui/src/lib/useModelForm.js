import { useRef, useState } from 'react'
import { TYPED, modelIn, origin, runsHere, serviceById, serviceOf } from './aiModels.js'

// What is typed and picked in ModelChoice, before it is saved. `onEdit` hears of every change.
export function useModelForm(onEdit) {
  const [cfg, setCfg] = useState(null)
  // The settings as stored; `cfg` also holds what is typed but not saved yet.
  const [saved, setSaved] = useState(null)
  // Whose key it is (an id in SERVICES), null until one is picked.
  const [serviceId, setServiceId] = useState(null)
  // The model's name is typed, not picked from the list.
  const [typed, setTyped] = useState(false)
  // The address and model last shown for each service, for going back to it.
  const drafts = useRef({})
  // Set by a save that lacked something, so the empty fields say so.
  const [incomplete, setIncomplete] = useState(false)
  // How many saves lacked something: each takes the keyboard to the first of it (ModelChoice).
  const [refused, setRefused] = useState(0)
  // Which of the two on this computer was last chosen, for going back to it.
  const lastHere = useRef('ollama')

  // Start from the stored settings. `unchosen` starts with no provider picked.
  function load(config, { unchosen = false } = {}) {
    setSaved(config)
    setCfg({ ...config, llm_api_key: '', ...(unchosen && { llm_provider: null }) })
    const found = serviceOf(config)
    setServiceId(found?.id ?? null)
    setTyped(!!found && !modelIn(found, config.llm_model))
  }

  // What the server stored: the key is not shown again.
  function stored(config) {
    setCfg({ ...config, llm_api_key: '' })
    setSaved(config)
  }

  function set(key, value) {
    setCfg(c => ({ ...c, [key]: value }))
    onEdit?.()
  }

  const keepDraft = () => {
    if (serviceId) drafts.current[serviceId] = { llm_base_url: cfg.llm_base_url, llm_model: cfg.llm_model }
  }

  function pickService(id) {
    if (id === serviceId) return
    keepDraft()
    const service = serviceById(id)
    const next = drafts.current[id] ?? { llm_base_url: service.address ?? '', llm_model: service.first ?? '' }
    // A key typed for one service is not carried to the next.
    setCfg(c => ({ ...c, ...next, llm_provider: 'openai', llm_api_key: '' }))
    setServiceId(id)
    setTyped(!modelIn(service, next.llm_model))
    setIncomplete(false)
    onEdit?.()
  }

  function choose(id) {
    if (id === choice) return
    if (online) keepDraft()
    // With no key of one's own in use, the saved service stays as it is, and its key with it.
    const service = id === 'openai' && drafts.current[serviceId]
      ? drafts.current[serviceId]
      : { llm_base_url: saved.llm_base_url, llm_model: saved.llm_model }
    const llm_provider = id === 'computer' ? lastHere.current : id
    setCfg(c => ({ ...c, ...service, llm_provider, llm_api_key: '' }))
    setIncomplete(false)
    onEdit?.()
  }

  function pickModel(value) {
    setTyped(value === TYPED)
    set('llm_model', value === TYPED ? '' : value)
  }

  if (runsHere(cfg?.llm_provider)) lastHere.current = cfg.llm_provider
  const keySaved = !!saved?.llm_api_key_set && origin(cfg?.llm_base_url) === origin(saved.llm_base_url)
  const choice = runsHere(cfg?.llm_provider) ? 'computer' : cfg?.llm_provider
  const online = choice === 'openai'
  const service = online ? serviceById(serviceId) : undefined
  const errors = {
    choice: !!cfg && !choice && 'Choose one to go on.',
    service: online && !service && 'Choose whose key you have.',
    key: service?.company && !keySaved && !cfg.llm_api_key && `Enter your ${service.company} API key.`,
    model: service && !cfg.llm_model?.trim() && 'Enter the name of the model.',
    address: service && !cfg.llm_base_url?.trim() && 'Enter the endpoint.',
  }
  const errorFor = field => (incomplete && errors[field]) || undefined

  // What belongs to the choice and nothing else, to be tried or stored.
  function values() {
    const { llm_provider, llm_base_url, llm_model, llm_api_key, ollama_url, ollama_model } = cfg
    if (online) return { llm_provider, llm_base_url, llm_model, ...(llm_api_key && { llm_api_key }) }
    return llm_provider === 'ollama' ? { llm_provider, ollama_url, ollama_model } : { llm_provider }
  }

  // Whether it can be saved as it is; what is missing says so from then on.
  function complete() {
    const lacking = Object.values(errors).some(Boolean)
    setIncomplete(lacking)
    if (lacking) setRefused(n => n + 1)
    return !lacking
  }

  return {
    cfg, saved, choice, provider: cfg?.llm_provider, service, serviceId, typed, keySaved, refused,
    errorFor, load, stored, set, choose, pickService, pickModel, complete, values,
  }
}
