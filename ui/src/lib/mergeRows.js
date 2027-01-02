// A list read again, put over the one on the screen.

/** The server's order (list_transactions): the sorted column, then the id. */
export function inOrder(sort, order) {
  const key = row => (sort === 'amount' ? row.amount : row.txn_date)
  const way = order === 'asc' ? 1 : -1
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  return (a, b) => way * (compare(key(a), key(b)) || compare(a.id, b.id))
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

/**
 * `fresh` with the rows of `shown` that are in use (`held`, ids) and no longer in it, each at
 * its place in the order. A row that did not change is the same object, and a list in which
 * nothing did is `shown` itself, so the screen draws only what is new.
 */
export function mergeRows(shown, fresh, { held = new Set(), compare }) {
  const was = new Map(shown.map(row => [row.id, row]))
  const merged = fresh.map(row => (same(was.get(row.id), row) ? was.get(row.id) : row))
  const ids = new Set(fresh.map(row => row.id))
  for (const row of shown) {
    if (!held.has(row.id) || ids.has(row.id)) continue
    const at = merged.findIndex(other => compare(other, row) > 0)
    merged.splice(at < 0 ? merged.length : at, 0, row)
  }
  return merged.length === shown.length && merged.every((row, i) => row === shown[i]) ? shown : merged
}
