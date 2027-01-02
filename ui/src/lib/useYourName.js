import { useCallback, useState } from 'react'
import { api } from './api.js'
import { useLoad } from './useLoad.js'

/**
 * Who the person is, as the first page and Settings ask for it. `you`: what is kept, null
 * until it is read. `name`: what the field shows. `changed`: there is something to save.
 * `save` rejects when it could not be, and what was typed stays.
 */
export function useYourName() {
  const { data: you, error, reload, setData } = useLoad(useCallback(() => api.get('/config/you'), []))
  const [typed, setName] = useState(null)
  const name = typed ?? you?.name ?? ''
  const sent = name.trim()

  async function save() {
    const answer = await api.put('/config/you', { name: sent })
    setData({ name: answer?.name ?? sent })
    setName(now => (now === typed ? null : now)) // what was typed meanwhile is still to be saved
  }

  return { you, error, reload, name, setName, save, changed: sent !== (you?.name ?? '') }
}
