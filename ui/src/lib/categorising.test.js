import { describe, it, expect } from 'vitest'
import { milestone, observe, progressWords, shortLeft, timeWords } from './categorising.js'

// A run watched once a second, as the app does: `decided(s)` is how many transactions have
// been decided s seconds in. Returns what was known after every second.
function watch({ total, decided, seconds, from = 0, before = null }) {
  const seen = []
  let pace = before
  for (let s = from; s <= from + seconds; s++) {
    pace = observe(pace, { done: Math.min(total, decided(s)), total, now: s * 1000 })
    seen.push(pace)
  }
  return seen
}
const every = secondsEach => s => Math.floor(s / secondsEach)

describe('the time left', () => {
  it('is not said before the pace is known, and is right once it is', () => {
    const seen = watch({ total: 180, decided: every(3), seconds: 60 })
    expect(seen.slice(0, 15).every(p => p.left === null)).toBe(true)
    // A minute in, 160 are left at 3 seconds each.
    expect(seen.at(-1).left).toBe(8)
  })

  it('waits for enough transactions, however slow the model is', () => {
    const seen = watch({ total: 30, decided: every(12), seconds: 84 })
    expect(seen[60].left).toBeNull()
    expect(seen[84].left).toBe(5)
  })

  it('only goes down while the pace holds, minute by minute', () => {
    const seen = watch({ total: 100, decided: every(3), seconds: 300 }).map(p => p.left).filter(Boolean)
    expect(seen.at(-1)).toBe(0.5)
    for (let i = 1; i < seen.length; i++) expect(seen[i], `second ${i}`).toBeLessThanOrEqual(seen[i - 1])
    expect(new Set(seen).size).toBeLessThanOrEqual(6)
  })

  it('does not jump about when the model is uneven', () => {
    // 2 and 4 seconds in turn, after which the average is 3.
    const seen = watch({ total: 200, decided: s => Math.floor(s / 6) * 2 + (s % 6 >= 2 ? 1 : 0), seconds: 240 })
      .map(p => p.left).filter(Boolean)
    const rises = seen.filter((left, i) => i > 0 && left > seen[i - 1])
    expect(rises).toEqual([])
  })

  it('is not fooled by the many that rules settle at once, at the start or in a later file', () => {
    // 60 settled by rules in the third second, then one every 4 seconds, and 40 more at once at 60s.
    const decided = s => (s < 3 ? 0 : 60 + Math.floor((s - 3) / 4) + (s >= 60 ? 40 : 0))
    const seen = watch({ total: 200, decided, seconds: 80 })
    expect(seen[40].left).toBe(9) // 131 left at 4 seconds each: 8.7 minutes
    expect(seen[80].left).toBe(6) // 81 left: 5.4 minutes, coming down from 6
  })

  it('does not blame the model while the run gets ready, and begins to count once it has', () => {
    const ready = watch({ total: 0, decided: () => 0, seconds: 90 })
    expect(ready.some(p => p.slow)).toBe(false)
    const seen = watch({ total: 30, decided: () => 0, seconds: 30, from: 91, before: ready.at(-1) })
    expect(seen[15].slow).toBe(false)
    expect(seen[30].slow).toBe(true)
  })

  it('goes away when the model stops answering, says so, and comes back after', () => {
    const decided = s => (s < 60 ? Math.floor(s / 3) : s < 120 ? 20 : 20 + Math.floor((s - 120) / 3) + 1)
    const seen = watch({ total: 180, decided, seconds: 150 })
    expect(seen[59].left).not.toBeNull()
    expect(seen[70]).toMatchObject({ slow: false })
    expect(seen[100]).toMatchObject({ slow: true, left: null })
    expect(seen[125]).toMatchObject({ slow: false })
    expect(seen[125].left).toBe(8) // 158 left at 3 seconds each, as before the pause
  })

  it('says the model is slow when nothing at all has been decided for a while', () => {
    const seen = watch({ total: 20, decided: () => 0, seconds: 30 })
    expect(seen[15].slow).toBe(false)
    expect(seen[30].slow).toBe(true)
  })

  it('does not call a steady slow model slow', () => {
    const seen = watch({ total: 30, decided: every(15), seconds: 150 })
    expect(seen.slice(30).some(p => p.slow)).toBe(false)
  })

  it('takes another file into account at once', () => {
    const first = watch({ total: 60, decided: every(3), seconds: 60 })
    expect(first.at(-1).left).toBe(2)
    const [next] = watch({ total: 260, decided: every(3), seconds: 0, from: 61, before: first.at(-1) })
    expect(next.left).toBe(10)
  })

  it('starts over when the run does, after the app was restarted', () => {
    const first = watch({ total: 60, decided: every(3), seconds: 60 })
    const again = observe(first.at(-1), { done: 0, total: 40, now: 90_000 })
    expect(again).toMatchObject({ left: null, slow: false })
  })
})

describe('the words', () => {
  it('rounds time the way a person says it', () => {
    expect([0.5, 1, 6, 45, 60, 90, 120, 150].map(timeWords)).toEqual([
      'less than a minute left', 'about 1 minute left', 'about 6 minutes left', 'about 45 minutes left',
      'about 1 hour left', 'about 1 and a half hours left', 'about 2 hours left', 'about 2 and a half hours left',
    ])
  })

  const run = { done: 42, total: 180, left: 6, slow: false, behind: null }
  it('says how many of how many, and the time once it is known', () => {
    expect(progressWords(run)).toEqual({ title: 'Categorising 42 of 180, about 6 minutes left', aside: null })
    expect(progressWords({ ...run, left: null }).title).toBe('Categorising 42 of 180')
    expect(shortLeft(run)).toBe('about 6 minutes left')
  })

  it('says when the count is not known yet, when the model is slow, and what it waits for', () => {
    expect(progressWords({ ...run, done: 0, total: 0, left: null }).title).toBe('Getting ready to categorise')
    expect(progressWords({ ...run, left: null, slow: true })).toEqual({
      title: 'Categorising 42 of 180', aside: 'Still working. The model is taking a while to answer.',
    })
    expect(progressWords({ ...run, done: 0, total: 31, left: null, behind: 'model_download' })).toEqual({
      title: 'Waiting to categorise 31 transactions', aside: 'It starts once the AI model has downloaded.',
    })
    expect(progressWords({ ...run, done: 0, total: 1, left: null, behind: 'reembed' })).toEqual({
      title: 'Waiting to categorise 1 transaction', aside: 'It starts once matching has been updated.',
    })
  })

  it('tells a screen reader at the start, at each quarter and when it is slow, not at every tick', () => {
    const said = []
    for (let done = 0; done <= 180; done++) {
      const words = milestone({ ...run, done, slow: done === 100 })
      if (words !== said.at(-1)) said.push(words)
    }
    expect(said).toEqual([
      'Categorising 180 transactions.', 'Categorising, a quarter done.', 'Categorising, half done.',
      'Still categorising. The model is taking a while to answer.', 'Categorising, half done.',
      'Categorising, three quarters done.',
    ])
    expect(milestone(null)).toBe('')
  })
})
