import { cx } from './ui/cx.js'

// A choice among a few, drawn as a card with a native radio in it: the whole card is the
// label, so it is as easy to hit as the radio, and a keyboard user has the radio's own keys.
export default function ChoiceCard({ name, checked, disabled = false, onChange, title, children }) {
  return (
    <label
      className={cx(
        'flex items-start gap-3 border-b border-rule py-3 pointer-coarse:min-h-11',
        'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
        disabled ? 'cursor-not-allowed' : 'cursor-pointer',
      )}
    >
      <input
        type="radio"
        name={name}
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="mt-1 size-4 shrink-0 accent-accent"
      />
      <div>
        <div className="text-base text-ink">{title}</div>
        <div className="mt-0.5 text-sm text-muted">{children}</div>
      </div>
    </label>
  )
}
