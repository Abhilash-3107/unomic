import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { api } from '../lib/api.js'
import { useOnUndone } from '../lib/undone.js'

// Whether anyone has decided which AI categorises, "none" included: null until the server
// has said. Only a plain no counts as no: when the question fails, or outside the provider,
// nobody is sent to the first-run page who may have been through it.
const ModelChosenContext = createContext({ chosen: true, setChosen: () => {} })

export function ModelChosenProvider({ children }) {
  const [chosen, setChosen] = useState(null)

  useEffect(() => {
    let stale = false
    // What was chosen meanwhile, on the screen, wins over this answer.
    const answer = value => { if (!stale) setChosen(now => now ?? value) }
    api.get('/config').then(cfg => answer(cfg?.model_chosen !== false), () => answer(true))
    return () => { stale = true }
  }, [])

  // An assistant may have asked to set the model, and been allowed to.
  useOnUndone(() => {
    if (!chosen) api.get('/config').then(cfg => { if (cfg?.model_chosen) setChosen(true) }, () => {})
  })

  const value = useMemo(() => ({ chosen, setChosen }), [chosen])
  return <ModelChosenContext.Provider value={value}>{children}</ModelChosenContext.Provider>
}

export const useModelChosen = () => useContext(ModelChosenContext)
