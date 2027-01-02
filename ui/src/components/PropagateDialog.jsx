import { useState } from 'react'
import dayjs from 'dayjs'
import { useDevMode } from '../contexts/DevModeContext.jsx'
import { count } from '../lib/plural.js'
import Amount from './Amount.jsx'
import { Button, Checkbox, Dialog } from './ui'

// Gives the category of one answer to others the app put elsewhere, as ticked. `propagate` is
// { label, items }, items as GET /annotations/{id}/similar lists them.
export default function PropagateDialog({ propagate, onApply, onDismiss, applying }) {
  const { label, items } = propagate
  const devMode = useDevMode()
  const [selected, setSelected] = useState(() => new Set(items.map(i => i.transaction_id)))
  const canApply = !applying && selected.size > 0

  function toggle(id) {
    setSelected(s => {
      const next = new Set(s)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  // Escape is "No thanks"; Enter applies to what is ticked.
  return (
    <Dialog
      open
      size="lg"
      title={`Apply "${label}" to similar transactions?`}
      onClose={onDismiss}
      onConfirm={() => { if (canApply) onApply([...selected]) }}
      footer={(
        <>
          <Button onClick={onDismiss}>No thanks</Button>
          <Button variant="primary" onClick={() => onApply([...selected])} disabled={!canApply}>
            {applying ? 'Applying…' : `Apply to ${count(selected.size, 'transaction')}`}
          </Button>
        </>
      )}
    >
      <p className="mb-3 text-sm text-muted">
        These look like the same payee{items.some(it => it.own) ? '.' : ' and were categorised for you.'} Untick any that are different.
      </p>
      <div className="grid gap-3">
        {items.map(it => (
          <Checkbox
            key={it.transaction_id}
            checked={selected.has(it.transaction_id)}
            onChange={() => toggle(it.transaction_id)}
            label={(
              <span className="block min-w-0">
                <span className="block truncate text-ink">{it.payee}</span>
                <span className="text-sm text-muted">
                  {dayjs(it.txn_date).format('DD MMM')} · <Amount value={it.amount} debitCredit={it.debit_credit} /> · currently {it.category}{it.own && ', your own answer'}
                  {devMode && it.similarity != null && ` · ${Math.round(it.similarity * 100)}% similar`}
                </span>
              </span>
            )}
          />
        ))}
      </div>
    </Dialog>
  )
}
