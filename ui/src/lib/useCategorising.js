import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'

// The categorising at work, over every statement in line: { done, total, left, slow, behind },
// or null when there is none. A run that is over in a moment is never given, so nothing
// flashes on the screen for it.
export function useCategorising() {
  const run = useAnnotationJob()?.run
  return run?.shown ? run : null
}
