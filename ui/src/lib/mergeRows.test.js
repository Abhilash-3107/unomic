import { describe, it, expect } from 'vitest'
import { inOrder, mergeRows } from './mergeRows.js'

const row = (id, txn_date, amount = 10, more = {}) => ({ id, txn_date, amount, ...more })
const newest = inOrder('date', 'desc')

describe('mergeRows', () => {
  it('is the list on the screen itself when nothing changed', () => {
    const shown = [row('b', '2026-11-02'), row('a', '2026-11-01')]
    expect(mergeRows(shown, shown.map(r => ({ ...r })), { compare: newest })).toBe(shown)
  })

  it('keeps the same object for each row that did not change', () => {
    const shown = [row('b', '2026-11-02'), row('a', '2026-11-01')]
    const merged = mergeRows(shown, [row('c', '2026-11-03'), { ...shown[0] }, row('a', '2026-11-01', 10, { category: 'Travel' })], { compare: newest })
    expect(merged.map(r => r.id)).toEqual(['c', 'b', 'a'])
    expect(merged[1]).toBe(shown[0])
    expect(merged[2]).not.toBe(shown[1])
  })

  it('leaves a row in use at its place in the order, whichever it is', () => {
    const shown = [row('d', '2026-11-04', 1), row('c', '2026-11-03', 9), row('b', '2026-11-02', 5), row('a', '2026-11-01', 7)]
    const ids = (sort, order, held) => mergeRows(shown, [shown[0], shown[2]], { held: new Set(held), compare: inOrder(sort, order) }).map(r => r.id)
    expect(ids('date', 'desc', ['c', 'a'])).toEqual(['d', 'c', 'b', 'a'])
    expect(ids('date', 'desc', [])).toEqual(['d', 'b'])
    // d (1), b (5), and a (7) after both.
    expect(ids('amount', 'asc', ['a'])).toEqual(['d', 'b', 'a'])
  })

  it('orders rows of the same day by their id, as the server does', () => {
    expect([row('a', '2026-11-01'), row('c', '2026-11-01'), row('b', '2026-11-01')].sort(newest).map(r => r.id)).toEqual(['c', 'b', 'a'])
  })
})
