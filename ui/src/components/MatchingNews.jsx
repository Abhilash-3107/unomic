import { useEffect, useRef } from 'react'
import { api } from '../lib/api.js'
import { readStored, writeStored } from '../lib/storage.js'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'

// What this browser was last told, so that it is said once and not after every statement.
const TOLD = 'fc_matching_told'

// Says once, after a run, that similar transactions could not be matched and why. From then
// on Settings says it, until matching has worked again. An Ollama that is only stopped is
// not news, and someone without an AI model did not ask for matching.
export default function MatchingNews() {
  const { job } = useAnnotationJob()
  const toast = useToast()
  const before = useRef(null)

  useEffect(() => {
    const over = before.current?.kind === 'annotate' && before.current.id !== job?.id
    before.current = job
    if (!over) return
    api.get('/health').then(health => {
      if (health.embeddings === 'ok') return writeStored(TOLD, null)
      const stopped = health.embedding_provider === 'ollama' && health.ollama !== 'ok'
      if (health.embeddings !== 'unavailable' || health.llm_provider === 'none' || stopped) return
      if (readStored(TOLD) === health.embeddings_message) return
      writeStored(TOLD, health.embeddings_message)
      toast(`Similar transactions were not matched. ${health.embeddings_message}`, 'info', { duration: 0, key: 'matching' })
    }, () => {})
  }, [job, toast])

  return null
}
