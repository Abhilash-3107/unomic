import { cx } from './ui/cx.js'

// How far a job in the background is. With the whole not known yet (`total` 0) the bar moves
// without a value, to a screen reader too.
export default function ProgressBar({ label, done, total, className }) {
  const pct = total ? Math.min(100, Math.round((done / total) * 100)) : null
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct ?? undefined}
      className={cx('overflow-hidden rounded-full bg-active', className)}
    >
      {pct === null ? (
        <div className="h-full w-1/3 animate-progress-indeterminate rounded-full bg-accent" />
      ) : (
        <div className="h-full rounded-full bg-accent transition-[width] duration-slow ease-out" style={{ width: `${pct}%` }} />
      )}
    </div>
  )
}
