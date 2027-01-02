import { api } from './api.js'
import { labelOf } from './categoryOptions.js'
import { couldnt } from './errors.js'
import { count } from './plural.js'
import { readStored, writeStored } from './storage.js'
import { shortName } from './text.js'

// "Who is this?": asked once about a payee the person just said is someone they know.

const PEOPLE_LABELS = ['Peer Transfer', 'Family']
export const asksWho = label => label?.category === 'Transfers' && PEOPLE_LABELS.includes(label.subcategory)

// The payees it was asked about and left unanswered, for this browser. Kept as numbers worked
// out from the name, so that no name stays behind here when the data is deleted.
const ASKED_KEY = 'fc_who_asked'
const ASKED_MAX = 1000
const payeeOf = found => found.match || found.transactionId
function numberOf(text) {
  let [a, b] = [0xdeadbeef, 0x41c6ce57]
  for (const char of text) {
    a = Math.imul(a ^ char.codePointAt(0), 2654435761)
    b = Math.imul(b ^ char.codePointAt(0), 1597334677)
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`
}
const askedBefore = () => (readStored(ASKED_KEY) ?? '').split(' ').filter(Boolean)
export function leftUnanswered(found) {
  const asked = askedBefore()
  const payee = numberOf(payeeOf(found))
  if (!asked.includes(payee)) writeStored(ASKED_KEY, [...asked, payee].slice(-ASKED_MAX).join(' '))
}

const suggest = (transactionId, name) => api.get(`/people/suggest?${new URLSearchParams({
  transaction_id: transactionId, ...(name && { name }),
})}`)

/** Someone else in People with the name typed, or null. */
export const findNamesake = (found, name) => suggest(found.transactionId, name).then(r => r?.namesake ?? null)

/**
 * What to ask about a transaction just put in `label`, or null when there is nothing to ask:
 * it is no transfer to a person, the payee is known already, or it was asked before. Only an
 * offer hangs on it, so a failure is null too.
 */
export async function findWho(transactionId, label) {
  if (!asksWho(label)) return null
  try {
    const found = await suggest(transactionId)
    if (typeof found?.match !== 'string' || found.existing?.relationship) return null
    const who = { ...found, transactionId }
    return askedBefore().includes(numberOf(payeeOf(who))) ? null : who
  } catch {
    return null
  }
}

/** "as a friend", "as your landlord"; nothing for no one in particular. */
export function asWords(relationship) {
  if (!relationship || relationship === 'other') return ''
  if (relationship === 'family') return ' as family'
  return ` as ${['friend', 'colleague'].includes(relationship) ? 'a' : 'your'} ${relationship}`
}

/**
 * Save the answer: the person, and then the category that fits them on the transactions it was
 * asked about, which hold the person's own answer by now and so follow nobody. `person` is the
 * one in People it is, or null to add one. Rejects when the person could not be saved. Returns
 * { changes, label, message }: the changes in the order they were made, which is how an undo
 * wants them.
 */
export async function saveWho({ found, label, transactionIds }, { person, name, relationship }) {
  const saved = person
    ? await api.patch(`/people/${person.id}`, {
      relationship,
      ...(person.id === found.existing?.id ? { name } : found.match && { upi: found.match }),
    })
    : await api.post('/people', { name, upi: found.match || null, relationship })
  const changes = [saved.change_id]
  const fits = saved.label ?? label
  let [now, failed] = [label, '']
  if (labelOf(fits) !== labelOf(label)) {
    try {
      const res = await api.post('/annotations/bulk-label', {
        transaction_ids: transactionIds,
        label: fits,
        seen: transactionIds.map(id => ({
          transaction_id: id, category: label.category, subcategory: label.subcategory, source: 'manual',
        })),
      })
      changes.push(res.change_id)
      now = fits
    } catch (e) {
      failed = ` ${couldnt(`change this to ${labelOf(fits)}`, e)}`
    }
  }
  const n = saved.updated ?? 0
  const others = n ? `, and ${count(n, 'other transaction')} ${n === 1 ? 'was' : 'were'} updated` : ''
  return {
    changes: changes.filter(Boolean),
    label: now,
    message: `${shortName(saved.name ?? name)} is in People${asWords(relationship)}${others}.`
      + `${saved.consequence ? ` ${saved.consequence}` : ''}${failed}`,
  }
}
