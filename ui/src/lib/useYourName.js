import { useCallback, useState } from 'react'
import { api } from './api.js'
import { useLoad } from './useLoad.js'

const UNTOUCHED = { name: null, bank: null }

/**
 * Who the person is, as the first page and Settings ask for it. `you`: what is kept, null
 * until it is read. `name` and `bankName`: what the two fields show. The bank name follows the
 * first field for someone who never gave either, until they edit it. `changed`: there is
 * something to save. `save` rejects when it could not be, and what was typed stays.
 */
export function useYourName() {
  const { data: you, error, reload, setData } = useLoad(useCallback(() => api.get('/config/you'), []))
  const [typed, setTyped] = useState(UNTOUCHED)
  const name = typed.name ?? you?.name ?? ''
  const given = Boolean(you?.name || you?.bank_name)
  const bankName = typed.bank ?? (given ? you.bank_name ?? '' : name)
  const sent = { name: name.trim(), bank_name: bankName.trim() }

  async function save() {
    const answer = await api.put('/config/you', sent)
    setData({ name: answer?.name ?? sent.name, bank_name: answer?.bank_name ?? sent.bank_name })
    // What was typed meanwhile is still to be saved.
    setTyped(now => ({ name: now.name === typed.name ? null : now.name, bank: now.bank === typed.bank ? null : now.bank }))
  }

  return {
    you, error, reload, name, bankName, save,
    setName: value => setTyped(now => ({ ...now, name: value })),
    setBankName: value => setTyped(now => ({ ...now, bank: value })),
    changed: sent.name !== (you?.name ?? '') || sent.bank_name !== (you?.bank_name ?? ''),
  }
}
