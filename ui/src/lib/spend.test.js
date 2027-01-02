import { describe, it, expect } from 'vitest'
import { shownLeft, spendRows } from './spend.js'

const figures = (categories, extras, moneyOut, guesses = 0) => ({
  verdict: { money_out: moneyOut },
  categories: categories.map(([category, net, guess = 0]) => ({ category, net, guess })),
  breakdown: { extras: extras.map(([key, label, total, guess = 0]) => ({ key, label, total, guess })) },
  guesses: { money_out: guesses },
})
const sum = rows => rows.reduce((t, r) => t + r.total, 0)

describe('spendRows', () => {
  it('lists the largest and puts the rest in one row, so the rows add up to Spent', () => {
    const rows = spendRows(figures(
      [['Housing', 500], ['Food & Dining', 300], ['Shopping', 200], ['Transport', 100], ['Health', 50], ['Travel', 20]],
      [['transfers', 'Transfers and cash', 400], ['paid_back', 'Refunds', 30]],
      1600,
    ), 5, '2026-10')
    expect(rows.map(r => r.label)).toEqual(['Housing', 'Transfers and cash', 'Food & Dining', 'Shopping', 'Transport', 'Everything else', 'Later refunded or paid back'])
    expect(sum(rows)).toBe(1600)
  })

  it('gives the rounding to Everything else, which is no one list, and without it one rupee to a row', () => {
    const rows = spendRows(figures([['A', 10.4], ['B', 10.4], ['C', 10.4]], [], 31.2), 5, '2026-10')
    expect(rows.map(r => r.total)).toEqual([11, 10, 10])
    // Never more than a rupee on one row, and on those that rounding took the most from.
    const five = spendRows(figures([['A', 100.45], ['B', 90.49], ['C', 80.49], ['D', 70.45], ['E', 60.45]], [], 402.33), 5, '2026-10')
    expect(five.map(r => r.total)).toEqual([100, 91, 81, 70, 60])
    const under = spendRows(figures([['A', 10.9], ['B', 9.5], ['C', 8.5], ['D', 7.5], ['E', 6.5]], [], 42.9), 5, '2026-10')
    expect(under.map(r => r.total)).toEqual([11, 9, 8, 8, 7])
    const many = spendRows(figures([['A', 10.4], ['B', 10.4], ['C', 10.4]], [], 31.2), 2, '2026-10')
    expect(many.map(r => [r.label, r.total])).toEqual([['A', 10], ['B', 10], ['Everything else', 11]])
    // Never so much that Everything else has nothing left to show.
    const tiny = spendRows(figures([['A', 10.5], ['B', 10.5], ['C', 0.6]], [], 21.6), 2, '2026-10')
    expect(tiny.map(r => r.total)).toEqual([10, 11, 1])
  })

  it('names refunds and paybacks on a line of their own, which is not spending', () => {
    const rows = spendRows(figures([['A', 100], ['B', 50]], [['paid_back', 'Refunds', 30]], 180), 5, '2026-10')
    expect(rows.map(r => [r.label, r.total, !!r.plain])).toEqual([['A', 100, false], ['B', 50, false], ['Later refunded or paid back', 30, true]])
    // A refund of something bought in another month takes away from what was spent.
    const back = spendRows(figures([['A', 100], ['B', -40]], [], 60), 5, '2026-10')
    expect(back.map(r => [r.label, r.total, !!r.plain])).toEqual([['A', 100, false], ['Refunds from other months, taken off', -40, true]])
  })

  it('has no Everything else when the listed rows are all of it', () => {
    expect(spendRows(figures([['A', 10], ['B', 5]], [], 15), 5, '2026-10').map(r => r.label)).toEqual(['A', 'B'])
  })

  it('says which part of a row is a guess, the rest row taking what is left of the guesses', () => {
    const rows = spendRows(figures([['A', 100, 40], ['B', 50, 0], ['C', 30, 20]], [], 180, 60), 2, '2026-10')
    expect(rows.map(r => r.guess)).toEqual([40, 0, 20])
  })

  it('opens the transactions each row is made of, in its month, and every category of the month for the rest', () => {
    const rows = spendRows(figures(
      [['Food & Dining', 30], ['Uncategorized', 20], ['B', 1]], [['transfers', 'Transfers and cash', 25], ['other', 'Other money out', 22]], 98,
    ), 4, '2026-10')
    expect(rows.map(r => [r.label, r.to])).toEqual([
      ['Food & Dining', '/transactions?category=Food+%26+Dining&month=2026-10'],
      ['Transfers and cash', '/transactions?category=Transfers&month=2026-10'],
      // The one kind left: money that went out and was called income.
      ['Other money out', '/transactions?category=Income&month=2026-10'],
      ['No category', '/transactions?category=Uncategorized&month=2026-10'],
      ['Everything else', '/money-map/2026-10?open=categories'],
    ])
  })
})

describe('shownLeft', () => {
  it('is what remains of the figures as shown, so the four add up', () => {
    // 100.4 came in and 50.5 and 20.5 went: shown 100, 51 and 21, so 28 is left, not 29.
    expect(shownLeft({ money_in: 100.4, money_out: 50.5, invested: 20.5, kept: 29.4 })).toBe(28)
  })
})
