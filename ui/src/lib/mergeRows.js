// A list read again, put over the one on the screen.

/** The server's order (list_transactions): the sorted column, then the id. */
export function inOrder(sort, order) {
  const key = row => (sort === 'amount' ? row.amount : row.txn_date)
  const way = order === 'asc' ? 1 : -1
  const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  return (a, b) => way * (compare(key(a), key(b)) || compare(a.id, b.id))
}

/**
 * The list read again (`fresh`) with the rows kept on the screen though they are no longer in
 * it (`kept`), each at its place in the order. When that is what the screen shows already, it is
 * the same list (`shown`), so nothing is drawn again.
 */
export function mergeRows(shown, fresh, kept, compare) {
  const merged = [...fresh]
  for (const row of kept) {
    const at = merged.findIndex(other => compare(other, row) > 0)
    merged.splice(at < 0 ? merged.length : at, 0, row)
  }
  return JSON.stringify(merged) === JSON.stringify(shown) ? shown : merged
}
