/** How long the screen waits for something only an offer hangs on. */
export const LOOKUP_MS = 5000

/** What `promise` gives, or null when it fails or is still on its way after LOOKUP_MS. */
export function inTime(promise) {
  let timer
  const late = new Promise(resolve => { timer = setTimeout(resolve, LOOKUP_MS, null) })
  return Promise.race([promise.catch(() => null), late]).finally(() => clearTimeout(timer))
}
