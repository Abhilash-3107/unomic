import { describe, it, expect } from 'vitest'
import { inOrder, mergeRows } from './mergeRows.js'

const row = (id, txn_date, amount = 10, more = {}) => ({ id, txn_date, amount, ...more })
const newest = inOrder('date', 'desc')

describe('mergeRows', () => {
  it('is the list on the screen itself when nothing changed', () => {
    const shown = [row('b', '2026-11-02'), row('a', '2026-11-01')]
    expect(mergeRows(shown, [{ ...shown[0] }], [{ ...shown[1] }], newest)).toBe(shown)
  })

  it('is the new list when a row came or changed', () => {
    const shown = [row('a', '2026-11-01')]
    const fresh = [row('b', '2026-11-02'), row('a', '2026-11-01', 10, { category: 'Travel' })]
    expect(mergeRows(shown, fresh, [], newest)).toEqual(fresh)
  })

  it('puts a kept row at its place in the order, whichever it is', () => {
    const d = row('d', '2026-11-04', 1), c = row('c', '2026-11-03', 9), b = row('b', '2026-11-02', 5), a = row('a', '2026-11-01', 7)
    const ids = (sort, order, kept) => mergeRows([], [d, b], kept, inOrder(sort, order)).map(r => r.id)
    expect(ids('date', 'desc', [a, c])).toEqual(['d', 'c', 'b', 'a'])
    expect(ids('date', 'desc', [])).toEqual(['d', 'b'])
    // d (1), b (5), and a (7) after both.
    expect(ids('amount', 'asc', [a])).toEqual(['d', 'b', 'a'])
  })

  it('orders rows of the same day by their id, as the server does', () => {
    expect([row('a', '2026-11-01'), row('c', '2026-11-01'), row('b', '2026-11-01')].sort(newest).map(r => r.id)).toEqual(['c', 'b', 'a'])
  })
})
