import { useId, useState } from 'react'
import { flushSync } from 'react-dom'
import { Link } from 'react-router-dom'
import Amount, { Percent } from '../Amount.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { commitments } from '../month/parts.jsx'
import { Button, Card, Section } from '../ui'
import { cx } from '../ui/cx.js'
import { txnFilterPath } from '../../lib/txnLink.js'
import { monthName } from '../../lib/months.js'
import Opens, { Named } from './Opens.jsx'
import { ALL_TIME } from '../../contexts/PeriodContext.jsx'
import { categoryLabel, changeKind, comparedWords, monthValue, spanWords } from './words.js'

const Money = ({ value, className }) => <Amount value={value} decimals={0} className={className} />
const ROW = 'flex min-h-13 items-center justify-between gap-4 border-t border-rule py-2'

// A long list shows its first rows. The rest are kept off the screen only, so a printed
// page still has them all. A single row is never kept back: the button would take its room.
const LATER = 'hidden print:block'
const CATEGORIES_FIRST = 6
const REPEATS_FIRST = 5
const worthShortening = (total, shown) => total - shown > 1

function ShowAll({ open, total, controls, onToggle }) {
  function toggle(e) {
    const button = e.currentTarget
    flushSync(() => onToggle(!open))
    // A list that closes takes its button up with it, and one that opens pushes it down,
    // perhaps out of sight. A pointer that opens it stays where the new rows are. A click
    // with no count is the keyboard's.
    if (open || e.detail === 0) button.scrollIntoView?.({ block: 'nearest' })
  }
  return (
    <Button variant="ghost" size="sm" className="mt-1 -ml-3 print:hidden" aria-expanded={open} aria-controls={controls} onClick={toggle}>
      {open ? 'Show fewer' : `Show all ${total}`}
    </Button>
  )
}

// A category over the months compared: a thin line, its last point marked. The figures are
// in the chart's table, and in the panel the row opens.
function Spark({ values }) {
  if (values.length < 3) return <span />
  const max = Math.max(1, ...values)
  const points = values.map((v, i) => [(i / (values.length - 1)) * 92 + 4, 24 - (Math.max(0, v) / max) * 20])
  const [x, y] = points.at(-1)
  return (
    <svg aria-hidden="true" viewBox="0 0 100 28" className="h-7 w-full overflow-visible">
      <polyline points={points.map(p => p.map(n => n.toFixed(1)).join(',')).join(' ')} fill="none" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="stroke-muted" />
      <circle cx={x.toFixed(1)} cy={y.toFixed(1)} r="4" className="fill-accent stroke-surface" />
    </svg>
  )
}

function Change({ kind, amount }) {
  if (kind === 'same') return 'About the same'
  if (kind === 'varies') return 'Varies'
  return <><Money value={Math.abs(amount)} /> {amount > 0 ? 'more' : 'less'}</>
}

// The columns follow the card's own width. Names win: as it narrows the trend line goes
// first, then the change moves under the name. A category name wraps and is never cut.
const GRID = 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto_1rem] items-center gap-x-3 @min-[28rem]:grid-cols-[1.25rem_minmax(0,1fr)_6rem_7.5rem_1rem] @min-[36rem]:grid-cols-[1.25rem_minmax(0,1fr)_6.25rem_6rem_7.5rem_1rem]'
const PAIR = 'grid grid-cols-[1.25rem_minmax(0,1fr)_auto_1rem] items-center gap-x-3 @min-[34rem]:grid-cols-[1.25rem_minmax(0,1fr)_6rem_6rem_7.5rem_1rem]'
// Under the name while the card is narrow, in its own column once it is not.
const UNDER = 'col-span-2 col-start-2 row-start-2'

// Every kind of spending, the largest first, with any that changed and the one asked for
// kept among those shown. With three or more months to compare: its line, its average and
// what changed. With two: the two months side by side.
export function Categories({ categories, months, compared, average, only, chosen, onChoose }) {
  const at = key => months.find(m => m.month === key)
  const named = compared?.recent.length === 1 && compared.earlier.length === 1 ? [at(compared.earlier[0]), at(compared.recent[0])] : null
  const two = named?.every(Boolean) ? named : null
  // The two side by side only when they are all there is: a longer history keeps its
  // average and its trend lines.
  const whole = months.filter(m => m.status === 'complete')
  const pair = whole.length <= 2 ? two : null
  const lined = !pair && compared ? whole : []
  const about = pair
    ? `${spanWords([pair[0]])} and ${spanWords([pair[1]])} side by side`
    : only
      ? `In ${spanWords([only])}`
      : [average && 'Average month', compared && comparedWords(compared)].filter(Boolean).join(', and ')
  const [all, setAll] = useState(false)
  const listId = useId()
  // With no average the server has no order of size, so the only month's figures give it.
  const ordered = only ? [...categories].sort((a, b) => monthValue(only, b.key) - monthValue(only, a.key)) : categories
  const marked = ordered.map((c, i) => {
    // Two months compared have no change from the server: it is one less the other.
    const difference = two ? monthValue(two[1], c.key) - monthValue(two[0], c.key) : c.change
    // `unsaid`: the server will not say this change (the No category row could be it).
    const kind = c.unsaid ? null : two ? (difference ? 'changed' : 'same') : compared ? changeKind(c) : null
    // Two months differ in nearly every category, so there a difference keeps no row.
    const moved = !two && (kind === 'changed' || kind === 'varies')
    return { c, difference, kind, first: i < CATEGORIES_FIRST || moved || chosen === c.key }
  })
  const shortened = worthShortening(marked.length, marked.filter(r => r.first).length)
  const rows = shortened ? marked : marked.map(r => ({ ...r, first: true }))
  return (
    <Section title="Categories" className="@container">
      {about && <p className="-mt-2 mb-3 text-sm text-muted">{about}</p>}
      {pair && (
        <div aria-hidden="true" className={cx(PAIR, 'pb-1 text-sm text-muted @max-[34rem]:hidden')}>
          <span /><span />
          {pair.map(m => <span key={m.month} className="text-right">{monthName(m.month).slice(0, 3)}</span>)}
        </div>
      )}
      <ul id={listId}>
        {rows.map(({ c, difference, kind, first }) => {
          const values = (pair ?? []).map(m => monthValue(m, c.key))
          return (
            <li key={c.key} className={cx(!all && !first && LATER)}>
              <button
                type="button"
                aria-pressed={chosen === c.key}
                onClick={() => onChoose(chosen === c.key ? null : c.key)}
                className={cx(pair ? PAIR : GRID, 'relative min-h-14 w-full cursor-pointer border-t border-rule py-2 text-left transition-colors duration-base hover:bg-hover', chosen === c.key ? 'font-semibold text-accent' : 'text-ink')}
              >
                {/* The row for transfers and cash is no category: it takes the Transfers icon, as on This month. */}
                <CategoryIcon category={c.kind === 'extra' && c.key === 'transfers' ? 'Transfers' : c.key} size={18} />
                <span className="min-w-0 break-words">{categoryLabel(c.label)}</span>{' '}
                {pair ? (
                  <>
                    <span className="col-span-2 col-start-2 row-start-3 flex flex-wrap gap-x-4 text-sm @min-[34rem]:contents @min-[34rem]:text-base">
                      {values.map((v, i) => (
                        <span key={pair[i].month} className="@min-[34rem]:text-right">
                          <span className="text-muted @min-[34rem]:sr-only">{monthName(pair[i].month).slice(0, 3)} </span><Money value={v} />{' '}
                        </span>
                      ))}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="hidden @min-[36rem]:block"><Spark values={lined.map(m => monthValue(m, c.key))} /></span>
                    <span className="text-right">{(only || c.average != null) && <Money value={only ? monthValue(only, c.key) : c.average} />}</span>
                  </>
                )}{' '}
                {/* Only a change is there to read. A screen reader is still told of none, and
                    the words take no place, so the name stays in the middle of its row. */}
                <span className={kind === 'changed' || kind === 'varies' ? cx('text-sm', kind === 'changed' ? 'text-ink' : 'text-muted', UNDER, pair
                  ? '@min-[34rem]:col-span-1 @min-[34rem]:col-start-auto @min-[34rem]:row-start-auto @min-[34rem]:text-right'
                  : '@min-[28rem]:col-span-1 @min-[28rem]:col-start-auto @min-[28rem]:row-start-auto @min-[28rem]:text-right') : 'sr-only'}
                >
                  {kind && <Change kind={kind} amount={difference} />}
                </span>
                <span className="col-start-[-2] row-start-1"><Opens /></span>
              </button>
            </li>
          )
        })}
      </ul>
      {shortened && <ShowAll open={all} total={rows.length} controls={listId} onToggle={setAll} />}
    </Section>
  )
}

// What goes out every month, with what that is in a year. Money invested every month is not
// spending, so it is listed apart and no total here takes it.
function Repeats({ recurring, average, changed, account, all, onAll }) {
  const spending = commitments(recurring.filter(r => r.spending))
  const invested = commitments(recurring.filter(r => !r.spending))
  const monthly = spending.reduce((sum, r) => sum + r.amount, 0)
  // No share of an average month that the charges exceed, or that is of other accounts.
  const share = !changed && average?.money_out > 0 && monthly <= average.money_out ? monthly / average.money_out : null
  const total = spending.length + invested.length
  const shortened = worthShortening(total, REPEATS_FIRST)
  // The charges come first, as the line over them and the finding speak of them.
  const shown = [...spending, ...invested].slice(0, shortened ? REPEATS_FIRST : total)
  const id = useId()
  const later = rows => cx(!all && !rows.some(r => shown.includes(r)) && LATER)
  const row = r => (
    <li key={r.name} className={later([r])}>
      <Link to={txnFilterPath({ payeeKeys: r.keys, month: ALL_TIME, account })} state={{ payeeName: r.name }} className={cx(ROW, 'hover:bg-hover')} data-row="repeat">
        <Named figure={<Money value={r.amount} className="text-ink" />}>
          <span className="block w-0 min-w-full truncate text-ink" title={r.name}>{r.name}</span>
          <span className="block text-sm whitespace-nowrap text-muted"><Money value={r.amount * 12} /> a year</span>
        </Named>
        <Opens />
      </Link>
    </li>
  )
  return (
    <>
      {spending.length === 0 && invested.length === 0 ? (
        <p className="text-muted">Nothing repeats every month yet. It shows up after a few months of statements.</p>
      ) : (
        <>
          <div id={id}>
            {spending.length > 0 && (
              <div className={later(spending)} data-part="spending">
                <p className="-mt-2 mb-3 text-sm text-pretty text-muted">
                  Spending only, <Money value={monthly} /> in all{share != null && <>, <Percent value={share} /> of an average month</>}
                </p>
                <ul>{spending.map(row)}</ul>
              </div>
            )}
            {invested.length > 0 && (
              <div className={later(invested)}>
                <h3 className={cx('mb-2 text-sm text-muted', spending.length > 0 && 'mt-5')}>Invested every month, not counted above</h3>
                <ul>{invested.map(row)}</ul>
              </div>
            )}
          </div>
          {shortened && <ShowAll open={all} total={total} controls={id} onToggle={onAll} />}
        </>
      )}
    </>
  )
}

function Frequent({ payees, windowWords, older, account }) {
  return (
    <>
      <p className="mb-3 text-sm text-muted">{windowWords}</p>
      <ul>
        {payees.slice(0, 5).map(p => (
          <li key={p.keys.join('|') || p.label}>
            <Link to={txnFilterPath({ payeeKeys: p.keys, month: ALL_TIME, account })} state={{ payeeName: p.label }} className={cx(ROW, 'hover:bg-hover')} data-row="frequent">
              <Named figure={<Money value={p.total} className="text-ink" />}>
                <span className="block w-0 min-w-full truncate text-ink" title={p.label}>{p.label}</span>
                <span className="block text-sm text-muted">{p.count === 1 ? 'Once' : `${p.count} times`}</span>
              </Named>
              <Opens />
            </Link>
          </li>
        ))}
      </ul>
      {older && <p className="mt-2 text-sm text-muted">Opening one shows every month you have added.</p>}
    </>
  )
}

// What goes out again and again, in one card: the charges that repeat, then the places gone to.
export function Habits({ recurring, average, changed, payees, windowWords, older, account, repeatsRef, allRepeats, onAllRepeats }) {
  return (
    <Card>
      <section ref={repeatsRef} tabIndex={-1} aria-labelledby="repeats" className="rounded-control">
        <h2 id="repeats" className="mb-3 font-medium text-ink">Repeats every month</h2>
        <Repeats recurring={recurring} average={average} changed={changed} account={account} all={allRepeats} onAll={onAllRepeats} />
      </section>
      {payees.length > 0 && (
        <section aria-labelledby="places" className="mt-6">
          <h2 id="places" className="mb-1 font-medium text-ink">Where you go most</h2>
          <Frequent payees={payees} windowWords={windowWords} older={older} account={account} />
        </section>
      )}
    </Card>
  )
}
