import { count } from './plural.js'

// How far categorising has got and how long it may still take: the numbers and the words,
// in one place, for every screen that shows them.

// How long without a transaction being decided before the model is called slow. A model
// whose usual pace is slower than this is given four times that.
const QUIET_MS = 20_000
// The time left is said once this many transactions, over at least this long, kept one pace.
const STEADY_COUNT = 5
const STEADY_MS = 10_000
// The pace is that of the latest moves, so it follows a model that warms up or slows down.
const MOVES = 30

// The times that are said, in minutes: under a minute, each minute to ten, then by five, then
// by half an hour.
function nearest(minutes) {
  if (minutes < 0.75) return 0.5
  if (minutes < 10.5) return Math.max(1, Math.round(minutes))
  const step = minutes < 57.5 ? 5 : 30
  return Math.round(minutes / step) * step
}
const gapDown = left => (left <= 1 ? 0.5 : left <= 10 ? 1 : left <= 60 ? 5 : 30)
const gapUp = left => (left < 1 ? 0.5 : left < 10 ? 1 : left < 60 ? 5 : 30)

// What is said follows the estimate down, and up only when it is clearly off, so the words
// do not go back and forth over a boundary.
function settle(said, minutes) {
  if (said === null) return nearest(minutes)
  if (minutes < said - 0.75 * gapDown(said)) return Math.min(said, nearest(minutes))
  if (minutes > said + Math.max(0.75 * gapUp(said), 0.3 * said)) return Math.max(said, nearest(minutes))
  return said
}

const each = moves => moves.reduce((t, m) => t + m.ms, 0) / moves.reduce((t, m) => t + m.n, 0)

// The moves that went at the model's pace. Rules and remembered payees settle many at once,
// and a call that hung is not how the rest will go: neither says how long the model needs.
function paced(moves) {
  const rates = moves.map(m => m.ms / m.n).sort((a, b) => a - b)
  const usual = rates[Math.floor(rates.length / 2)]
  return moves.filter(m => m.ms / m.n >= usual / 5 && m.ms / m.n <= usual * 5)
}

function steady(moves) {
  if (moves.reduce((t, m) => t + m.n, 0) < STEADY_COUNT || moves.reduce((t, m) => t + m.ms, 0) < STEADY_MS) return false
  const half = Math.floor(moves.length / 2)
  const [a, b] = [each(moves.slice(0, half)), each(moves.slice(half))]
  return Math.max(a, b) <= 2 * Math.min(a, b)
}

/**
 * What is known of the pace after one more look: `before` is what the last look gave (null on
 * the first), `now` is milliseconds on a clock that only goes forward. `left` is the time left
 * in minutes as it is said, null while it is not known; `slow` is a model that has gone quiet.
 */
export function observe(before, { done, total, now }) {
  const fresh = !before || done < before.done
  const pace = fresh ? { moves: [], movedAt: now, met: false, known: false, left: null } : { ...before }
  if (!fresh && done > before.done) {
    // The first move began before anyone was looking, or is the batch the rules settled.
    if (before.met) pace.moves = [...before.moves, { ms: now - before.movedAt, n: done - before.done }].slice(-MOVES)
    pace.met = true
    pace.movedAt = now
  }
  const moves = pace.moves.length >= 2 ? paced(pace.moves) : []
  const perItem = moves.length ? each(moves) : 0
  const quiet = now - pace.movedAt
  const slow = quiet > Math.max(QUIET_MS, 4 * perItem)
  // Once the pace has been steady it stays known: a pause takes the time away only while it lasts.
  const known = pace.known || (moves.length >= 2 && steady(moves))
  let { left } = pace
  if (slow) left = null
  else if (known) {
    const minutes = Math.max(0, (total - done) * perItem - Math.min(quiet, perItem)) / 60_000
    left = settle(!fresh && total > before.total ? null : left, minutes)
  }
  return { ...pace, done, total, known, slow, left }
}

export function timeWords(minutes) {
  if (minutes < 1) return 'less than a minute left'
  if (minutes < 60) return `about ${count(minutes, 'minute')} left`
  const hours = Math.floor(minutes / 60)
  return minutes % 60 ? `about ${hours} and a half hours left` : `about ${count(hours, 'hour')} left`
}

const WAITS_FOR = {
  model_download: 'the AI model has downloaded',
  reembed: 'matching has been updated',
}
const SLOW = 'The model is taking a while to answer.'

/**
 * The line: what is happening, how far it is and how long it may take. `aside` is a sentence
 * the person should hear beside it, or null.
 */
export function progressWords({ done, total, left, slow, behind }) {
  if (behind) {
    return {
      title: total ? `Waiting to categorise ${count(total, 'transaction')}` : 'Waiting to categorise',
      aside: `It starts once ${WAITS_FOR[behind] ?? 'other work in the background is done'}.`,
    }
  }
  const title = total ? `Categorising ${done} of ${total}` : 'Getting ready to categorise'
  return {
    title: total && left !== null ? `${title}, ${timeWords(left)}` : title,
    aside: slow ? `Still working. ${SLOW}` : null,
  }
}

/** The same in a small space: how long it may take, or that it is still at work. */
export const shortLeft = ({ left, slow }) => (slow ? 'still working' : left === null ? null : timeWords(left))

const QUARTERS = ['', 'a quarter', 'half', 'three quarters']

/** What a screen reader hears: the start, each quarter and a model gone quiet, never every tick. */
export function milestone(run) {
  if (!run) return ''
  const { done, total, slow, behind } = run
  if (behind) {
    const { title, aside } = progressWords(run)
    return `${title}. ${aside}`
  }
  if (slow) return `Still categorising. ${SLOW}`
  if (!total) return 'Categorising your transactions.'
  const quarter = Math.min(3, Math.floor((done / total) * 4))
  return quarter ? `Categorising, ${QUARTERS[quarter]} done.` : `Categorising ${count(total, 'transaction')}.`
}
