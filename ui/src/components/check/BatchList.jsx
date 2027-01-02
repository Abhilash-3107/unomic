import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import dayjs from 'dayjs'
import Amount from '../Amount.jsx'
import CategoryBox from '../CategoryBox.jsx'
import CategoryIcon from '../CategoryIcon.jsx'
import { Button, Card } from '../ui'
import { cx } from '../ui/cx.js'
import { count } from '../../lib/plural.js'

const SHOWN = 8
// Of a payee's own transactions, opened under its row.
const LINES = 10
// A payee name of more letters than this keeps more of the row beside a long category.
const LONG_NAME = 24

// The category a row agrees to, always whole: it is what Yes saves. On one line where it
// fits, else the subcategory goes under it, with the mark between them.
function RowCategory({ category, subcategory, saved }) {
  const mark = saved ? '' : '?'
  return (
    <span className="min-w-0 flex-1 @min-[34rem]:text-right">
      <span className="inline-flex items-center gap-2 align-top">
        <CategoryIcon category={category} size={18} />
        {category}{subcategory ? '' : mark}
      </span>
      {subcategory && <>{' '}<span className="inline-block align-top">{`› ${subcategory}${mark}`}</span></>}
    </span>
  )
}

// "4 Nov", or from the first to the last of several: "4 to 22 Nov", "28 Oct to 4 Nov".
function daysOf(items) {
  const dates = items.map(item => item.txn_date).sort()
  const [from, to] = [dayjs(dates[0]), dayjs(dates.at(-1))]
  if (from.isSame(to, 'day')) return to.format('D MMM')
  return `${from.format(from.isSame(to, 'month') ? 'D' : 'D MMM')} to ${to.format('D MMM')}`
}

// The transactions of a row, newest first: the day, with its weekday to remember it by, what
// was noted on it, and the amount. No width of its own, which the row's columns would give way to.
function Lines({ id, group }) {
  const newest = [...group.items].sort((a, b) => b.txn_date.localeCompare(a.txn_date))
  const older = newest.length - LINES
  return (
    <ul id={id} aria-label={`Transactions of ${group.name}`} className="order-last col-span-full mb-2 mt-2 w-0 min-w-full space-y-1.5 border-l border-rule pl-3 text-sm text-muted">
      {newest.slice(0, LINES).map(item => (
        <li key={item.transaction_id} className="flex max-w-md items-baseline gap-3">
          <span className="w-24 shrink-0">{dayjs(item.txn_date).format('ddd, D MMM')}</span>
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{item.note}</span>
          <Amount value={Math.abs(item.amount)} debitCredit={item.debit_credit === 'credit' ? 'credit' : undefined} />
        </li>
      ))}
      {older > 0 && <li>and {older} older</li>}
    </ul>
  )
}

// One payee: who, how much and why, the guess, and the answer. Laid out by the width of the
// list and not of the window, which the menu and Ask Solon share. Where there is room the guess
// has what the name can spare; on a phone the name has the width, and the guess stands with the answer under it (above it
// on the narrowest, where the two do not fit side by side).
function Row({ group, saved, busy, disabled, locked, choosing, onAgree, onChoose }) {
  const [first] = group.items
  const [open, setOpen] = useState(false)
  const lines = useId()
  return (
    <li
      aria-label={group.name}
      data-check-row={group.key}
      // The keyboard is put on the row itself after an answer given in the box.
      tabIndex={-1}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1 border-t border-rule py-3 @min-[34rem]:grid-cols-[minmax(min-content,1fr)_fit-content(22rem)_auto] @min-[44rem]:py-1"
    >
      <div className={cx('min-w-0 @max-[27rem]:col-span-2', group.name.length > LONG_NAME ? '@min-[34rem]:min-w-48' : '@min-[34rem]:min-w-36')}>
        <p className="text-ink [overflow-wrap:anywhere]">{group.name}</p>
        <p className="text-sm text-muted @min-[34rem]:whitespace-nowrap">
          {group.items.length > 1
            && (
              <>
                <button
                  type="button"
                  aria-expanded={open}
                  aria-controls={open ? lines : undefined}
                  onClick={() => setOpen(o => !o)}
                  // The words are one line high: what a finger can press is more.
                  className="relative rounded-control underline decoration-rule underline-offset-4 after:absolute after:-inset-x-1 after:-inset-y-3 hover:text-ink hover:decoration-current aria-expanded:text-ink"
                >
                  {count(group.items.length, 'transaction')}
                </button>,{' '}
              </>
            )}
          <Amount value={group.total} debitCredit={first.debit_credit === 'credit' ? 'credit' : undefined} />, <span className="whitespace-nowrap">{daysOf(group.items)}</span>
        </p>
        {group.printed && <p className="text-sm text-muted [overflow-wrap:anywhere]">{group.printed} on your statement</p>}
        {/* The reason is read whole, on its own line. */}
        {group.reason && <p className="text-sm text-muted">{group.reason}</p>}
      </div>
      <p className="flex min-w-0 items-center font-medium text-accent @max-[18.5rem]:col-span-2 @min-[27rem]:@max-[34rem]:order-last">
        {saved || group.category
          ? <RowCategory saved={Boolean(saved)} {...(saved ?? { category: group.category, subcategory: first.subcategory })} />
          : <span className="flex-1 text-muted @min-[34rem]:text-right">No category</span>}
      </p>
      <div data-answers className="flex shrink-0 items-center gap-1">
        {group.canAgree && !saved && <Button onClick={onAgree} loading={busy} disabled={disabled}>Yes</Button>}
        <Button
          variant="ghost"
          onClick={event => { if (!locked) onChoose(group, event.currentTarget) }}
          // Not `disabled`, which would drop the keyboard from it.
          aria-disabled={locked || undefined}
          aria-haspopup="dialog"
          aria-expanded={choosing}
        >
          {group.category ? 'Change' : 'Choose'}
        </Button>
      </div>
      {open && group.items.length > 1 && <Lines id={lines} group={group} />}
    </li>
  )
}

// What is waiting, by payee. The fairly sure ones come first, every one of them, as one button
// confirms them together; the rest are read one by one, a few at first. Change and Choose open
// a small box at the row, where one pick answers for the payee (`onAnswer`); from it `onOpen`
// leads to the full card. `onAnswer` returns a promise, refused with the reason. `onGone` hears
// of a row that left, or became another question, while its box was open. `locked`: something is
// being saved or undone. `question` ({ key, label, title, body, onClose }) is asked in the box
// of that row, which has been answered with `label`: a Yes opens the box for it; `onAnswer` is given a way to see that the box is still open.
export default function BatchList({ groups, saving, locked, reveal, question, onConfirm, onAnswer, onOpen, onGone }) {
  const [all, setAll] = useState(false)
  // The row whose box is open, and the button that opened it.
  const [choosing, setChoosing] = useState(null)
  const anchor = useRef(null)
  const asked = groups.find(g => g.key === choosing)
  function toggle(group, button) {
    anchor.current = button
    setChoosing(choosing === group.key ? null : group.key)
  }
  // The open box's row as last drawn: who it is for, and its place on the list.
  const last = useRef(null)
  useEffect(() => {
    if (choosing === null) return
    if (asked) {
      const rows = [...document.querySelectorAll('[data-check-row]')]
      last.current = { group: asked, at: rows.findIndex(row => row.dataset.checkRow === choosing) }
      return
    }
    setChoosing(null)
    onGone(last.current.group, last.current.at)
  }, [choosing, asked, onGone])
  // Read after a save: the box may have been closed meanwhile.
  const openKey = useRef(null)
  openKey.current = choosing
  const asking = asked && question?.key === asked.key ? question : null
  const askedFor = question?.key
  useLayoutEffect(() => {
    if (!askedFor || openKey.current === askedFor) return
    anchor.current = document.querySelector(`[data-check-row="${CSS.escape(askedFor)}"] [aria-haspopup]`)
    if (anchor.current) setChoosing(askedFor)
  }, [askedFor])
  const sure = groups.filter(g => g.sure)
  const rest = groups.filter(g => !g.sure)
  // One asked about in its row is answered already.
  const toConfirm = sure.filter(g => g.key !== question?.key).flatMap(g => g.items)
  const sureCount = toConfirm.length
  // A row asked for further down (one an undo brought back) opens the whole list.
  if (!all && rest.findIndex(g => g.key === reveal) >= SHOWN) setAll(true)
  const shownRest = all ? rest : rest.slice(0, SHOWN)
  const list = rows => (
    <ul className="@container min-w-0">
      {rows.map(g => (
        <Row
          key={g.key}
          group={g}
          saved={question?.key === g.key ? question.label : null}
          busy={saving === g.key}
          disabled={saving !== null && saving !== g.key}
          onAgree={() => onConfirm(g.items, g.key)}
          locked={locked}
          choosing={choosing === g.key}
          onChoose={toggle}
        />
      ))}
    </ul>
  )
  return (
    <Card as="section" aria-label="Waiting, by payee">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-ink">{sureCount > 0 ? 'We are fairly sure about these' : 'These need a look'}</h2>
          <p className="text-sm text-muted">
            {sureCount > 0 ? 'Confirm them together, or one payee at a time.' : 'One answer covers all of that payee’s transactions.'}
          </p>
        </div>
        {sureCount > 0 && (
          <Button
            variant="primary"
            onClick={() => onConfirm(toConfirm, 'sure')}
            loading={saving === 'sure'}
            disabled={saving !== null && saving !== 'sure'}
          >
            {saving === 'sure' ? `Confirming ${sureCount}…` : `Confirm ${sureCount}`}
          </Button>
        )}
      </div>
      {sure.length > 0 && list(sure)}
      {shownRest.length > 0 && (
        <>
          {sureCount > 0 && <h3 className="border-t border-rule pb-1 pt-4 text-sm font-medium text-muted">These need a look</h3>}
          {list(shownRest)}
        </>
      )}
      {rest.length > shownRest.length && (
        <Button variant="ghost" className="-ml-4 mt-1" onClick={() => setAll(true)}>
          Show {rest.length - shownRest.length} more
        </Button>
      )}
      {asked && (
        <CategoryBox
          key={asked.key}
          anchor={anchor.current}
          beside={anchor.current.closest('li')}
          title={asking ? asking.title : asked.items.length > 1 ? `Category for all ${asked.items.length} from ${asked.name}` : `Category for ${asked.name}`}
          suggestions={asked.others}
          value={{ category: asked.category, subcategory: asked.items[0].subcategory }}
          onPick={label => onAnswer(asked, label, () => openKey.current === asked.key)}
          onClose={asking ? asking.onClose : () => setChoosing(null)}
          question={asking?.body}
          onAdd={words => onOpen(asked, words)}
        >
          <Button variant="ghost" size="sm" className="-ml-3" onClick={() => onOpen(asked)}>
            {asked.pair ? 'Pair with another transaction' : 'More options'}
          </Button>
        </CategoryBox>
      )}
    </Card>
  )
}
