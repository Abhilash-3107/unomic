import { api } from './api.js'
import { labelOf } from './categoryOptions.js'
import { inTime } from './inTime.js'
import { count } from './plural.js'
import { readStored, writeStored } from './storage.js'
import { shortName } from './text.js'
import { UNDONE_EVENT } from './undone.js'

// "Who is this?": asked once about a payee the person just said is someone they know.

const PEOPLE_LABELS = ['Peer Transfer', 'Family']
export const asksWho = label => label?.category === 'Transfers' && PEOPLE_LABELS.includes(label.subcategory)
export const isFamily = label => asksWho(label) && label.subcategory === 'Family'

// The payees it was asked about and left unanswered, for this browser. Kept as numbers worked
// out from the payee, so that no name stays behind here, each with the transaction it was
// asked about ("1ab2c:01HX...").
const ASKED_KEY = 'fc_who_asked'
const ASKED_MAX = 1000
function numberOf(text) {
  let [a, b] = [0xdeadbeef, 0x41c6ce57]
  for (const char of text) {
    a = Math.imul(a ^ char.codePointAt(0), 2654435761)
    b = Math.imul(b ^ char.codePointAt(0), 1597334677)
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`
}
const askedBefore = () => (readStored(ASKED_KEY) ?? '').split(' ').map(entry => entry.split(':')).filter(([, id]) => id)
const keepAsked = asked => writeStored(ASKED_KEY, asked.slice(-ASKED_MAX).map(entry => entry.join(':')).join(' ') || null)
const wasAsked = payee => askedBefore().some(([number]) => number === numberOf(payee))
export function leftUnanswered({ payee, transactionId }) {
  if (!wasAsked(payee)) keepAsked([...askedBefore(), [numberOf(payee), transactionId]])
}
// The answer it came with is undone, wherever that was asked for: so is leaving it unanswered.
window.addEventListener(UNDONE_EVENT, ({ detail }) => {
  if (detail.decided) return
  const asked = askedBefore()
  const left = asked.filter(([, id]) => !detail.transactions.includes(id))
  if (left.length < asked.length) keepAsked(left)
})
/** After "Delete all data". */
export const forgetAsked = () => writeStored(ASKED_KEY, null)

/**
 * What to ask about a transaction about to go in `label`: { payee, name, existing, namesake,
 * transactionId },
 * or null when there is nothing to ask. It is no transfer to a person, its line names nobody,
 * the payee is known already, or it was asked before. Only an offer hangs on it, so a failure,
 * or an answer that is too long in coming, is null too.
 */
export async function findWho(transactionId, label) {
  const found = asksWho(label) && await inTime(suggested(transactionId))
  return unsaid(found) && !wasAsked(found.payee) ? { ...found, transactionId } : null
}
const suggested = transactionId => api.get(`/people/suggest?${new URLSearchParams({ transaction_id: transactionId })}`)
const unsaid = found => Boolean(found?.payee && !found.existing?.relationship)

/** The same for a transaction that is open and in `label` already, for a button that stays:
 * also after it was left unanswered, and however long it takes. */
export async function stillWho(transactionId, label) {
  const found = asksWho(label) ? await suggested(transactionId).catch(() => null) : null
  return unsaid(found) ? { ...found, transactionId } : null
}

/** Save the answer: who it is, and the category that fits them, or `waiting` ({ label, seen })
 * that was held back for it, as one change. Refused, with them as `body.person`, when that is
 * someone in People other than `known_id`. */
export const nameWho = (transactionIds, { name, relationship, known_id }, waiting) =>
  api.post('/people/who', { transaction_ids: transactionIds, name, relationship, known_id, ...waiting })

/** What the person filter of Transactions takes: their id, or null when nothing finds them. */
export const personToken = person => (person.payees?.length || person.upi ? person.id : null)

/** "as a friend", "as your landlord"; nothing for no one in particular. */
export function asWords(relationship) {
  if (!relationship || relationship === 'other') return ''
  if (relationship === 'family') return ' as family'
  return ` as ${['friend', 'colleague'].includes(relationship) ? 'a' : 'your'} ${relationship}`
}

/** The category the transactions answered for have after an answer, or null with none. */
export const labelAfter = res => (res.stayed.length ? (res.stayed[0].category ? res.stayed[0] : null) : res.label)

/** What an answer did: who is in People, and how many transactions have their category now. */
export function whoMessage({ person, label, moved, stayed, consequence }) {
  const kept = stayed.length === 1 ? 'This transaction' : `${stayed.length} of these`
  const now = labelAfter({ stayed, label })
  return [
    `${shortName(person.name)} is in People${asWords(person.relationship)}.`,
    moved.length > 0 && `${count(moved.length, 'transaction')} ${moved.length === 1 ? 'is' : 'are'} now ${label.subcategory ?? label.category}.`,
    stayed.length > 0 && (now
      ? `${kept} ${stayed.length === 1 ? 'is' : 'are'} in ${labelOf(now)}.`
      : `${kept} ${stayed.length === 1 ? 'has' : 'have'} no category.`),
    consequence,
  ].filter(Boolean).join(' ')
}
