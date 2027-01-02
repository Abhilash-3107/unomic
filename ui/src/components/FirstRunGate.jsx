import { Navigate, useLocation } from 'react-router-dom'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useModelChosen } from '../contexts/ModelChosenContext.jsx'

// Where the app opens. Every other page can be opened before the first run is done: a backup
// is restored in Settings.
const ENTRANCES = ['/', '/month', '/add', '/check']

// Sends whoever has not chosen which AI categorises, or none, to the first-run page. With the
// sample data loaded they can look around first, until they add a statement.
export default function FirstRunGate({ children }) {
  const { pathname } = useLocation()
  const { chosen } = useModelChosen()
  const { sample, known } = useDemoData()
  if (chosen || !ENTRANCES.includes(pathname)) return children
  if (chosen === null || !known) {
    return <div role="status" className="flex min-h-dvh items-center justify-center bg-ground text-sm text-muted">Loading…</div>
  }
  return sample && pathname !== '/add' ? children : <Navigate to="/welcome" replace />
}
