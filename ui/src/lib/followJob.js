import { pollAnnotationJob } from './api.js'

// How often a server that stopped answering is asked again.
const AWAY_MS = 3000

// No answer came, as opposed to one that says what is wrong.
export const noAnswer = error => !error?.status

export const waitForAnswer = () => new Promise(resolve => { setTimeout(resolve, AWAY_MS) })

// A job to its end, through a restart of the app: the server goes on with the same job when it
// is back, so it is asked again until it answers. `onAway` is told each time it does not.
export async function followJob(id, onProgress, onAway) {
  for (;;) {
    try {
      return await pollAnnotationJob(id, onProgress)
    } catch (e) {
      if (!noAnswer(e)) throw e
      onAway?.()
      await waitForAnswer()
    }
  }
}
