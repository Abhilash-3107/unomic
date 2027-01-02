import { categoryName } from './categoryName.js'
import { txnFilterPath } from './txnLink.js'

// What was spent, as This month and Check show it: the largest few rows and one for the
// rest, which together are Spent (verdict.money_out) to the last figure shown. The rows
// are the categories and, among them, the money that left for people, cash and the like.
const REST = 'Everything else'

// The category behind each row that is not one itself: money to people and cash, and money
// that went out and was called income.
const EXTRA_CATEGORY = { transfers: 'Transfers', other: 'Income' }

// Left, as shown beside the other three: what remains of the figures on the screen. Each
// is rounded on its own, so the server's Left, rounded, can be a rupee off them; this one
// always adds up as read.
export const shownLeft = verdict => Math.round(verdict.money_in) - Math.round(verdict.money_out) - Math.round(verdict.invested)

// A row opens the transactions it is made of, in its month. Their money out is the row before
// refunds; the list says what was taken off (Transactions.jsx).
export function spendRows(figures, limit, month) {
  const { categories, breakdown, verdict, guesses } = figures
  const all = [
    ...categories.filter(c => c.net > 0).map(c => ({
      key: c.category, label: categoryName(c.category), category: c.category, amount: c.net,
      guess: c.category === 'Uncategorized' ? 0 : c.guess ?? 0, to: txnFilterPath({ category: c.category, month }),
    })),
    ...breakdown.extras.filter(e => e.key !== 'paid_back' && e.total > 0).map(e => ({
      key: e.key, label: e.label, category: e.key === 'transfers' ? 'Transfers' : null, amount: e.total,
      guess: e.guess ?? 0, to: txnFilterPath({ category: EXTRA_CATEGORY[e.key], month }),
    })),
  ].sort((a, b) => b.amount - a.amount)

  const rows = all.slice(0, limit).map(r => ({ ...r, total: Math.round(r.amount) }))
  const hidden = all.slice(limit)
  if (hidden.length) {
    const total = Math.round(hidden.reduce((t, r) => t + r.amount, 0))
    const unlisted = (guesses?.money_out ?? 0) - rows.reduce((t, r) => t + r.guess, 0)
    rows.push({ key: 'rest', label: REST, rest: true, category: null, total, guess: Math.max(0, Math.min(total, unlisted)), to: `/money-map/${month}?open=categories` })
  }
  // Spent is what left; the rows above are what it cost after refunds and paybacks. The
  // difference gets a line of its own, without a bar: it is not a kind of spending.
  const back = Math.round(verdict.money_out - all.reduce((t, r) => t + r.amount, 0))
  // What rounding leaves over goes to Everything else, so that each category still reads as its
  // own list does; where there is none, one rupee to a row, on those rounding moved the most.
  const left = Math.round(verdict.money_out) - back - rows.reduce((t, r) => t + r.total, 0)
  const rest = rows.at(-1)?.rest ? rows.at(-1) : null
  if (rest && rest.total + left > 0) rest.total += left
  else {
    const way = Math.sign(left)
    rows.filter(r => !r.rest).sort((a, b) => way * ((b.amount - b.total) - (a.amount - a.total)))
      .slice(0, Math.abs(left)).forEach(r => { r.total += way })
  }
  if (back !== 0) {
    rows.push({
      key: 'refunds', plain: true, category: null, total: back, guess: 0,
      label: back > 0 ? 'Later refunded or paid back' : 'Refunds from other months, taken off',
    })
  }
  return rows
}
