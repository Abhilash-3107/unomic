import { modelName } from './modelName.js'

// The ways to choose a model, for Settings and the first run (components/ModelChoice.jsx).

// Plain words first: where the model runs. Which model it is, is a choice inside that.
export const PROVIDERS = [
  { id: 'openai', label: 'A cloud hosted model', hint: 'Such as GPT or Claude, with your own API key.' },
  { id: 'computer', label: 'On this computer', hint: 'Private. Nothing leaves your computer.' },
  { id: 'none', label: 'No AI model', hint: 'Only built-in rules, your own rules and remembered payees are used.' },
]
export const ON_THIS_COMPUTER = [
  { id: 'ollama', label: 'Ollama', hint: 'Uses a model you run with Ollama.' },
  { id: 'local', label: 'Built-in download', hint: 'Downloads a model once (about 2.7GB), then works offline in the app.', needsAddOn: 'Needs an add-on and a restart of Unomic first. Then it downloads a model once (about 2.7GB).' },
]
export const runsHere = provider => ON_THIS_COMPUTER.some(p => p.id === provider)
const named = ids => ids.map(id => ({ id, label: modelName(id) }))
// Whose key it is. The rest follows from that: the address, and the models to pick from. The
// address decides the request that is sent (finance_copilot/pipeline/llm.py), so list a
// service only once the app has categorised with it. `first` is the model a new user gets.
export const SERVICES = [
  {
    id: 'claude',
    name: 'Claude',
    company: 'Anthropic',
    address: 'https://api.anthropic.com/v1',
    keys: 'https://platform.claude.com/keys/api-keys',
    keyLooks: 'sk-ant-…',
    first: 'claude-haiku-5-5',
    models: named(['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6']),
  },
  {
    id: 'openai',
    name: 'GPT',
    company: 'OpenAI',
    address: 'https://api.openai.com/v1',
    keys: 'https://platform.openai.com/api-keys',
    keyLooks: 'sk-…',
    first: 'gpt-6-luna',
    models: named(['gpt-6-luna', 'gpt-6.1-terra', 'gpt-6.2-sol', 'gpt-6.3-astra']),
  },
  { id: 'other', name: 'Other', models: [] },
]
export const TYPED = 'typed'
export const serviceById = id => SERVICES.find(s => s.id === id)
// The service a configuration uses; undefined when none was ever set up.
export const serviceOf = cfg => cfg.llm_base_url
  ? SERVICES.find(s => s.address && origin(s.address) === origin(cfg.llm_base_url)) ?? serviceById('other')
  : undefined
export const modelIn = (service, id) => service?.models.find(m => m.id === id)
// Scheme, host and port. A saved key belongs to them (finance_copilot/model_config.py).
export function origin(address) {
  try { return new URL(address).origin } catch { return address ?? '' }
}
export const OLLAMA_ADDRESS = 'http://localhost:11434'

// This computer under any of its names: what is sent there stays here.
const LOOPBACK = /^(localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/
function hostOf(address) {
  try { return new URL(address).hostname } catch { return '' }
}

// The model in use and where it runs, as a phrase for the middle of a sentence. Ollama runs
// its "cloud" models on its own servers.
export function modelInUse(cfg) {
  if (cfg.llm_provider === 'local') return { name: modelName(cfg.local_llm_model), where: 'on this computer' }
  const ollama = cfg.llm_provider === 'ollama'
  const id = ollama ? cfg.ollama_model : cfg.llm_model
  const host = hostOf(ollama ? cfg.ollama_url : cfg.llm_base_url)
  const where = ollama && /[-:]cloud$/i.test(id) ? 'cloud hosted'
    : !host || LOOPBACK.test(host) ? 'on this computer'
      : ollama ? `on ${host}` : 'cloud hosted'
  return { name: modelName(id) || 'your model', where }
}
