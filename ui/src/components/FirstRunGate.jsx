import { Navigate, useLocation } from 'react-router-dom'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useModelChosen } from '../contexts/ModelChosenContext.jsx'

// Where the app opens. Every other page can be opened before the first run is done: a backup
// is restored in Settings.
const ENTRANCES = ['/', '/month']

// Sends a new ledger to the first-run page, and every statement to be added until it is known
// which AI, or none, categorises it.
export default function FirstRunGate({ children }) {
  const { pathname } = useLocation()
  const { chosen } = useModelChosen()
  const { accounts, months, loading, error } = useLedger()
  const adding = pathname === '/add'
  if (chosen || !(adding || ENTRANCES.includes(pathname))) return children
  if (chosen === null || (loading && !adding)) {
    return <div role="status" className="flex min-h-dvh items-center justify-center bg-ground text-sm text-muted">Loading…</div>
  }
  const empty = !error && accounts.length === 0 && months.length === 0
  return adding || empty ? <Navigate to="/welcome" replace /> : children
}
