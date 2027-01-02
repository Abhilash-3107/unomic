import { api } from './api.js'
import { shortName } from './text.js'

// The transactions in another category than the one just given to `annotationId`, from its
// payee alone or from any that looks like it. Only an offer hangs on it, so a failure is none.
export async function differing(annotationId, { samePayee = false } = {}) {
  try {
    return (await api.get(`/annotations/${annotationId}/similar${samePayee ? '?same_payee=true' : ''}`)).filter(s => s.differs)
  } catch {
    return []
  }
}

/** "2 others from Meadow Bakery are in another category." */
export function othersMessage(n, name) {
  return `${n} ${n === 1 ? 'other' : 'others'}${name ? ` from ${shortName(name)}` : ''} ${n === 1 ? 'is' : 'are'} in another category.`
}
