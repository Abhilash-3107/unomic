import { api } from './api.js'
import { shortName } from './text.js'

// The transactions in another category than the one just given to `annotationId`, from its
// payee alone or from any that looks like it; with `own` the person's own earlier answers too.
// Only an offer hangs on it, so a failure is none.
export async function differing(annotationId, { samePayee = false, own = false } = {}) {
  const asked = [samePayee && 'same_payee=true', own && 'own=true'].filter(Boolean).join('&')
  try {
    return (await api.get(`/annotations/${annotationId}/similar${asked && `?${asked}`}`)).filter(s => s.differs)
  } catch {
    return []
  }
}

/** Give the category of `annotationId` to the ones ticked in `items`. */
export const giveToOthers = ({ annotationId, items }, ids) => api.post(`/annotations/${annotationId}/apply-to-similar`, {
  transaction_ids: ids,
  // Said only when the person's own answers were on the list they ticked.
  ...(items.some(it => it.own && ids.includes(it.transaction_id)) && { own: true }),
})

/** "2 others from Meadow Bakery are in another category." */
export function othersMessage(n, name) {
  return `${n} ${n === 1 ? 'other' : 'others'}${name ? ` from ${shortName(name)}` : ''} ${n === 1 ? 'is' : 'are'} in another category.`
}
