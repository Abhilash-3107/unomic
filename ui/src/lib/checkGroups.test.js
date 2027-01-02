import { describe, expect, it } from 'vitest'
import { checkGroups } from './checkGroups.js'
import sentences from './serverReasons.json'

const reasonShown = reason => checkGroups([{
  group_key: 'a|debit', transaction_id: 't', category: 'Food & Dining', subcategory: null, amount: 1, payee: 'Meadow Bakery',
  suggestions: [{ category: 'Food & Dining', subcategory: null, reason }],
}])[0].reason

describe('the reason on a Check row', () => {
  it.each(sentences.tells)('shows %s', reason => expect(reasonShown(reason)).toBe(reason))
  it.each(sentences.silent)('leaves out %s', reason => expect(reasonShown(reason)).toBeNull())
})

describe('the rows of Check', () => {
  const item = (id, extra = {}) => ({
    group_key: 'a|debit', transaction_id: id, category: 'Shopping', subcategory: null, amount: 1, payee: 'Meadow Bakery', suggestions: [], ...extra,
  })

  it('puts no guess and a guess of Uncategorized on one row, apart from a real guess', () => {
    const groups = checkGroups([item('1', { category: null }), item('2', { category: 'Uncategorized' }), item('3')])
    expect(groups.map(g => [g.category, g.items.map(it => it.transaction_id)])).toEqual([[null, ['1', '2']], ['Shopping', ['3']]])
  })

  it('offers what else any of the row could be, each once, at most three, and no pairing', () => {
    const s = (category, subcategory = null, extra = {}) => ({ category, subcategory, reason: 'Our best guess', ...extra })
    const [{ others, pair }] = checkGroups([
      item('1', { suggestions: [s('Self Transfers', null, { pair_with: 'x' }), s('Shopping'), s('Food & Dining', '')] }),
      item('2', { suggestions: [s('Food & Dining'), s('Shopping', 'Online'), s('Health', null, { reason: 'You chose this once for Meadow Bakery' }), s('Travel')] }),
    ])
    expect(others).toEqual([
      { category: 'Food & Dining', subcategory: null, reason: null },
      { category: 'Shopping', subcategory: 'Online', reason: null },
      { category: 'Health', subcategory: null, reason: 'You chose this once for Meadow Bakery' },
    ])
    expect(pair).toBe(true)
  })
})
