import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertCircle, AlertTriangle, FileText, FileUp, X } from 'lucide-react'
import { Link, useNavigate } from 'react-router-dom'
import { api } from '../lib/api.js'
import { addReport, useAddQueue } from '../contexts/AddQueueContext.jsx'
import { useAnnotationJob } from '../contexts/AnnotationJobContext.jsx'
import { useDemoData } from '../contexts/DemoDataContext.jsx'
import { useLedger } from '../contexts/LedgerContext.jsx'
import { useMonthStates } from '../contexts/MonthStatesContext.jsx'
import { usePeriod } from '../contexts/PeriodContext.jsx'
import { useToast } from '../contexts/ToastContext.jsx'
import { useChangeMessage } from '../lib/undo.js'
import { useOnUndone } from '../lib/undone.js'
import CategorisingLine from './CategorisingLine.jsx'
import ImportMapping from './ImportMapping.jsx'
import ModelLine from './ModelLine.jsx'
import LiveCategorising from './LiveCategorising.jsx'
import NameField from './NameField.jsx'
import Steps from './Steps.jsx'
import { Button, Card, IconButton, Page, PageHeader } from './ui'
import { cx } from './ui/cx.js'
import { earlierModel } from '../lib/annotationSummary.js'
import { statementSpan } from '../lib/dates.js'
import { monthName } from '../lib/months.js'
import { count } from '../lib/plural.js'
import { couldnt } from '../lib/errors.js'
import { shortName } from '../lib/text.js'
import { useCategorising } from '../lib/useCategorising.js'

// Adding statements, the first two of the three steps: choose or drop the files, which are
// sent one by one, watch each transaction get its category, and land on the month.
// Anything the person has to hear first (a warning, a file left out, no model) keeps them
// here, with the way on.

// A link inside a sentence: underlined, so it does not lean on colour to be found.
const LINK = 'rounded-control text-ink underline underline-offset-2 hover:text-muted'

// One line per file in a drop: what went in, then how categorising is going (how far it is
// stands once, above the list). The states are ready (chosen, not sent), uploading, sorting,
// sorted, needs (the file asks a question), locked (a PDF that waits for its password) and
// failed (it did not go in: the reason is shown and it can be retried).
function balanceLine(check) {
  if (!check || check.checked === 0) return 'No running balance in this file, so it could not be checked'
  return check.balanced
    ? 'Balance checks out'
    : `Balance check: ${check.consistent} of ${check.checked} steps reconcile`
}

// What the file brought: all of it, or only what the account did not have yet.
function addedLine(statement) {
  const already = statement.rows_already_in ?? 0
  if (already === 0) return `${count(statement.rows_added ?? statement.transaction_count, 'transaction')} added`
  return `${count(statement.rows_added, 'new transaction')}, ${already} already in your ledger`
}

const categorisedText = (done, left) => `${done} categorised, ${left} ${left === 1 ? 'needs' : 'need'} you`

function sortLine(entry) {
  if (entry.status === 'sorted') return entry.outcome ? categorisedText(entry.outcome.sorted, entry.outcome.needYou) : 'Categorised'
  if (entry.status === 'sortFailed') {
    // The reason is a sentence of its own: its full stop goes, so the line has one.
    const reason = entry.message?.replace(/[.\s]+$/, '')
    return `Categorising stopped${reason ? ` (${reason})` : ''}. Use Categorise again on Statements.`
  }
  if (!entry.job) return 'Getting started…'
  return entry.job.status === 'queued' ? 'Waiting to categorise' : 'Categorising'
}

// Where the statement went: into an account the ledger already had, or a new
// one, which is the moment to give it a name. Focus follows the keyboard: Escape
// returns to "Name it", saving lands on the line that now says the name.
function AccountLine({ statement, label, onName, accountNamed }) {
  const [naming, setNaming] = useState(false)
  const [named, setNamed] = useState(false)
  // An undo may have taken the name back: the row follows what the accounts now say.
  useOnUndone(() => setNamed(false))
  const lineRef = useRef(null)
  const nameItRef = useRef(null)
  // Where focus goes when the input closes. Null until the input has been used,
  // so a row that is only drawn never takes focus.
  const returnTo = useRef(null)
  useEffect(() => {
    if (naming || !returnTo.current) return
    const target = returnTo.current === 'button' ? nameItRef.current ?? lineRef.current : lineRef.current
    target?.focus()
    returnTo.current = null
  }, [naming])

  if (!statement.account_is_new) return <p className="mt-0.5 text-sm text-muted">Added to {label}</p>
  if (naming) {
    return (
      <div className="mt-1">
        <NameField
          initial=""
          onSave={async name => {
            if (await onName(name)) {
              returnTo.current = 'line'
              // A blank name clears it: nothing was named, so "Name it" stays.
              if (name.trim()) setNamed(true)
              setNaming(false)
            }
          }}
          onCancel={() => { returnTo.current = 'button'; setNaming(false) }}
        />
      </div>
    )
  }
  return (
    <p ref={lineRef} tabIndex={-1} className="mt-0.5 text-sm text-muted outline-none">
      Added to a new account, {label}.
      {/* Named here, in the column form, or from the statement list: nothing left to offer. */}
      {!named && !accountNamed && label === statement.account_label && (
        <>
          {' '}
          <button ref={nameItRef} type="button" onClick={() => setNaming(true)} className={LINK}>
            Name it
          </button>
        </>
      )}
    </p>
  )
}

function FileRow({ entry, onRemove, accountLabel, accountNamed, onNameAccount, onAnswer, onUnlock, rowRef }) {
  const { file, status, statement } = entry
  const added = statement && (
    <>
      {statementSpan(statement)}
      {' - '}{addedLine(statement)}
      {' - '}{balanceLine(statement.balance_check)}
    </>
  )
  return (
    <li
      ref={rowRef}
      tabIndex={-1}
      className="flex items-start gap-3 px-3 py-3 outline-none sm:px-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
    >
      <FileText size={16} aria-hidden="true" className="mt-0.5 shrink-0 text-muted max-sm:hidden" />
      <div className="min-w-0 flex-1">
        <span className="break-all text-sm text-ink">{file.name}</span>
        {status === 'ready' && <p className="mt-0.5 text-sm text-muted">Waiting</p>}
        {status === 'uploading' && !entry.ask && <p className="mt-0.5 text-sm text-muted">Reading the statement…</p>}
        {status === 'locked' && (
          <p className="mt-0.5 text-sm text-muted">
            Locked. It needs its password.{' '}
            <button type="button" aria-label={`Enter the password for ${file.name}`} onClick={() => onUnlock(entry.id)} className={LINK}>
              Enter it
            </button>
          </p>
        )}
        {status === 'failed' && <p className="mt-0.5 text-sm text-negative">{entry.message}</p>}
        {entry.ask && (status === 'needs' || status === 'uploading') && (
          <ImportMapping
            key={entry.ask.detail + entry.ask.needs.join()}
            ask={entry.ask}
            file={file}
            busy={status === 'uploading'}
            error={entry.message}
            onSubmit={answer => onAnswer(entry, answer)}
            onCancel={() => onAnswer(entry, null)}
          />
        )}
        {added && <p className="mt-0.5 text-sm text-muted">{added}</p>}
        {statement?.account_id && (
          <AccountLine
            statement={statement}
            label={accountLabel ?? statement.account_label}
            accountNamed={accountNamed}
            onName={name => onNameAccount(statement.account_id, name)}
          />
        )}
        {statement?.transfers_paired > 0 && (
          <p className="mt-0.5 text-sm text-muted">
            {count(statement.transfers_paired, 'transfer')} paired with your other accounts
          </p>
        )}
        {/* Warnings belong to the file they came from, so they sit on its row instead of in a toast. */}
        {statement?.warnings?.map(w => <p key={w} className="mt-0.5 text-sm text-warning">{w}</p>)}
        {['sorting', 'sorted', 'sortFailed'].includes(status) && (
          <p className={cx('mt-0.5 text-sm', status === 'sortFailed' ? 'text-warning' : 'text-ink')}>
            {sortLine(entry)}
          </p>
        )}
      </div>
      {onRemove && <IconButton size="sm" icon={X} label={`Remove ${file.name}`} onClick={onRemove} />}
    </li>
  )
}

export default function AddStatements() {
  const toast = useToast()
  const say = useChangeMessage()
  const navigate = useNavigate()
  const { removable, hosted, refresh: refreshDemoData } = useDemoData()
  const { job, ended } = useAnnotationJob()
  const categorising = useCategorising()
  const { setMonth } = usePeriod()
  const { reload: reloadMonths } = useMonthStates()
  // The app-wide accounts and months: told when a statement lands or an account is named.
  const { months = [], reload: reloadLedger } = useLedger()
  // The files of this drop, one entry each, and the ones refused up front. They are sent
  // by the queue, which outlives this page.
  const { entries, refused, batch, addFiles, removeEntry: dropEntry, retry, sendEntry, markSeen, tidy, askPassword } = useAddQueue()
  const [accounts, setAccounts] = useState([])
  const [dragOver, setDragOver] = useState(false)
  const [seeding, setSeeding] = useState(false)
  // The month most of what is being categorised belongs to, once known.
  const [liveMonth, setLiveMonth] = useState(null)
  const mounted = useRef(true)
  // Where focus goes when a file row is taken away (Escape on its form, Leave it out,
  // Remove): the next row, or the drop zone's file picker. Never the page.
  const dropRef = useRef(null)
  const rowRefs = useRef({})
  const focusAfterRemoval = useRef(null)

  // A visit starts without what an earlier one already showed; what this one shows is
  // marked as seen when it ends.
  useEffect(() => {
    mounted.current = true
    tidy()
    return () => { mounted.current = false; markSeen() }
  }, [tidy, markSeen])

  // A quiet read: the labels only say where each file went.
  const loadAccounts = useCallback(async () => {
    try { setAccounts(await api.get('/accounts') ?? []) } catch { /* the label from the upload stays */ }
  }, [])
  const addedCount = entries.filter(e => e.statement).length
  useEffect(() => { loadAccounts() }, [loadAccounts, addedCount])
  useOnUndone(loadAccounts)

  async function nameAccount(accountId, name) {
    try {
      const named = await api.patch(`/accounts/${accountId}`, { name })
      say(`Account named ${shortName(name)}`, named?.change_id, { onlyIfChanged: true })
      await loadAccounts()
      reloadLedger()
      return true
    } catch (e) {
      toast(couldnt('name this account', e), 'error')
      return false
    }
  }

  function removeEntry(id) {
    const at = entries.findIndex(e => e.id === id)
    const next = entries[at + 1] ?? entries[at - 1]
    focusAfterRemoval.current = next ? next.id : 'drop'
    dropEntry(id)
  }

  useEffect(() => {
    const target = focusAfterRemoval.current
    if (target === null) return
    focusAfterRemoval.current = null
    ;(target === 'drop' ? dropRef.current : rowRefs.current[target])?.focus()
  }, [entries])

  function onDrop(e) {
    e.preventDefault()
    setDragOver(false)
    addFiles(e.dataTransfer.files)
  }

  function onFileChange(e) {
    addFiles(e.target.files)
    // Clear the input so picking the same file again (after an upload, a
    // delete or Remove) still fires a change event.
    e.target.value = ''
  }

  // The form on a file's row: null means the person left the file out.
  async function answerEntry(entry, answer) {
    if (answer === null) {
      removeEntry(entry.id)
      return
    }
    await sendEntry(entry, answer)
  }

  const waiting = entries.find(e => e.status === 'ready')

  async function loadDemoData() {
    setSeeding(true)
    try {
      const s = await api.post('/data/demo')
      toast(`Demo loaded: ${count(s.transactions, 'transaction')} across ${count(s.months, 'month')}`, 'success', 5000)
      refreshDemoData()
      reloadLedger()
      reloadMonths()
      setMonth(null)
      navigate('/month')
    } catch (e) {
      toast(couldnt('load the sample data', e), 'error')
      setSeeding(false)
    }
  }

  // Reached again after a reload: the queue is gone, the server is still categorising.
  const atWork = entries.length === 0 && job?.kind === 'annotate' && job.statement_id ? job : null
  // Kept as it was from the end of the run until the month opens. Progress that went because
  // the app stopped answering is not an end: it comes back with the app.
  const lastAtWork = useRef(null)
  const endedBefore = useRef(ended)
  if (atWork) lastAtWork.current = atWork
  const landing = lastAtWork.current !== null && !job && entries.length === 0 && ended !== endedBefore.current
  const resumed = atWork ?? (landing ? lastAtWork.current : null)

  const accountLabels = new Map(accounts.map(a => [a.id, a.account_label]))
  const namedAccounts = new Set(accounts.filter(a => a.name).map(a => a.id))

  const added = entries.filter(e => e.statement)
  const statementIds = added.map(e => e.statement.id)
  const asking = entries.some(e => e.ask)
  const working = resumed ? true : !asking && entries.some(e => ['ready', 'uploading', 'sorting'].includes(e.status))
  // A file that waits for an answer does not hold up the way on for the others.
  const settled = entries.length > 0 && !entries.some(e => ['ready', 'uploading', 'sorting'].includes(e.status))
  const sortedEntries = entries.filter(e => e.status === 'sorted')
  const needYou = sortedEntries.reduce((t, e) => t + (e.outcome?.needYou ?? 0), 0)
  // What a switch of model left is told apart from what the model in use could not do.
  const switched = sortedEntries.filter(e => earlierModel(e.result))
  const others = sortedEntries.filter(e => !switched.includes(e))
  const earlier = switched.find(e => e.outcome?.needYou > 0)?.result ?? null
  const leftByOthers = others.reduce((t, e) => t + (e.outcome?.needYou ?? 0), 0)
  const noModel = leftByOthers > 0 && others.some(e => e.result.ai_active === false)
  const modelError = others.map(e => e.result.llm_error).find(Boolean) ?? null
  // Something the person has to hear before moving on keeps them here.
  const quiet = settled && refused.length === 0 && !noModel && !modelError && !earlier && entries.every(e =>
    e.status === 'sorted' && !e.statement.warnings?.length && e.statement.balance_check?.balanced !== false)

  // The month the statements belong to: the one holding most of what they brought.
  async function monthAdded() {
    // After a reload the statement being categorised is all that is known.
    const reloaded = entries.length === 0 ? lastAtWork.current?.statement_id : null
    if (reloaded && liveMonth) return liveMonth
    try {
      const ids = reloaded ? [reloaded] : statementIds
      const lists = await Promise.all(ids.map(id => api.get(`/transactions?statement_id=${id}&limit=1000`)))
      const per = new Map()
      for (const row of lists.flat()) per.set(row.txn_date.slice(0, 7), (per.get(row.txn_date.slice(0, 7)) ?? 0) + 1)
      const [best] = [...per].sort((a, b) => b[1] - a[1] || b[0].localeCompare(a[0]))
      if (best) return best[0]
    } catch { /* the statement says which month it starts in */ }
    return added.at(-1)?.statement.statement_month ?? null
  }

  const leaving = useRef(false)
  async function goToMonth() {
    if (leaving.current) return
    leaving.current = true
    const [month, list] = await Promise.all([monthAdded(), api.get('/accounts').catch(() => [])])
    if (!mounted.current) return
    reloadLedger()
    reloadMonths()
    setMonth(month)
    const account = added.map(e => e.statement)
      .find(s => s.account_is_new && !list?.find(a => a.id === s.account_id)?.name)
    navigate(month ? `/month/${month}` : '/month', {
      replace: true,
      // Nothing is said to have been added where the files that brought it are not known.
      state: entries.length === 0 ? null : {
        added: { batch, ...addReport(entries, refused), categorised: quiet, account: account ? { id: account.account_id, label: account.account_label } : null },
      },
    })
  }
  // A drop that ends with nothing to say goes to its month by itself, on the visit that
  // watched it work.
  const watched = useRef(false)
  if (working) watched.current = true
  useEffect(() => { if (quiet && watched.current) goToMonth() }, [quiet]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (landing) goToMonth() }, [landing]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasData = months.length > 0
  // Changes whenever a job says it has got further, so the rows are read again.
  const progress = resumed ? `${resumed.processed}` : entries.map(e => `${e.status}:${e.job?.processed ?? 0}`).join()
  // Categorising is watched from when it is known to take more than a moment until the files
  // say how it went. Without a model it is over at once, and nothing comes and goes for it.
  const underway = useRef(false)
  underway.current = working && (underway.current || categorising !== null)
  const watching = underway.current
  // What the files brought, and once categorising is over, how much of it was reached.
  const found = resumed ? resumed.total : added.reduce((t, e) => t + (e.statement.rows_added ?? e.statement.transaction_count ?? 0), 0)
  const done = resumed ? resumed.processed : added.reduce((t, e) => t + (
    // A run that stopped has done what it had reached, not the whole file.
    e.status === 'sorted' ? e.statement.rows_added ?? e.statement.transaction_count ?? 0 : e.job?.processed ?? 0), 0)
  const step = statementIds.length === 0 && !resumed ? 0 : 1
  const title = step === 0
    ? 'Add your bank statement'
    : watching ? `Categorising${liveMonth ? ` ${monthName(liveMonth)}` : ''}` : 'Statement added'
  const notes = step === 0
    ? ['PDF, CSV or Excel, the whole month', 'Every transaction gets a category', 'Whenever you like']
    : [found ? `${count(found, 'transaction')} found` : 'Added', working ? (watching ? 'In progress' : '') : found ? `${done} of ${found} done` : '', 'Whenever you like']
  const empty = entries.length === 0 && !resumed
  const failed = entries.filter(e => e.status === 'failed')
  const retryable = failed.filter(e => e.retry)

  return (
    <Page>
      <PageHeader
        title={title}
        actions={working && (statementIds.length > 0 || resumed)
          ? <Button variant="ghost" onClick={goToMonth}>Go to the month now</Button>
          : hasData && empty && <Button as={Link} to="/month">Cancel</Button>}
      />
      <Steps at={step} notes={notes} />

      <div className="mt-6 flex flex-col gap-4 max-nav:mt-3">
        {removable && (
          <div className="flex items-start gap-3 rounded-panel border border-warning bg-surface px-4 py-3">
            <AlertTriangle size={16} aria-hidden="true" className="mt-1 shrink-0 text-warning" />
            <p className="text-ink">
              Your ledger still has sample data. Use Remove sample data in the bar above first, so it
              doesn&apos;t mix with your own statement.
            </p>
          </div>
        )}

        {refused.length > 0 && (
          <div role="alert" className="flex items-start gap-3 rounded-panel border border-negative bg-surface px-4 py-3">
            <AlertCircle size={16} aria-hidden="true" className="mt-1 shrink-0 text-negative" />
            <div className="space-y-1">
              {refused.map(m => <p key={m} className="text-ink">{m}</p>)}
            </div>
          </div>
        )}

        {!empty && <CategorisingLine note="You can look around while this runs." hold={watching} />}
        {watching && step === 1 && (
          <LiveCategorising statementIds={resumed ? [resumed.statement_id] : statementIds} progress={progress} onMonth={setLiveMonth} />
        )}

        {entries.length > 0 && (
          <Card padded={false} className="overflow-hidden">
            <ul className="divide-y divide-rule">
              {entries.map(entry => (
                <FileRow
                  key={entry.id}
                  entry={entry}
                  accountLabel={accountLabels.get(entry.statement?.account_id)}
                  accountNamed={namedAccounts.has(entry.statement?.account_id)}
                  onNameAccount={nameAccount}
                  onAnswer={answerEntry}
                  onUnlock={askPassword}
                  rowRef={el => { if (el) rowRefs.current[entry.id] = el; else delete rowRefs.current[entry.id] }}
                  onRemove={['failed', 'needs', 'locked'].includes(entry.status) || (entry.status === 'ready' && entry.id !== waiting?.id)
                    ? () => removeEntry(entry.id)
                    : null}
                />
              ))}
            </ul>
          </Card>
        )}

        {retryable.length > 0 && (
          <Button className="self-start" variant={added.length ? 'secondary' : 'primary'} onClick={retry}>Try again</Button>
        )}

        {settled && !quiet && added.length > 0 && (
          <div role="status" className="space-y-3">
            {earlier && (
              <p className="text-muted">
                {earlierModel(earlier)}{earlier.model_changed === 'other' && ' Use Categorise again on Statements for the rest.'}
              </p>
            )}
            {modelError && (
              <p className="text-warning">
                Your AI model stopped answering, so what it had not reached was left for you. Check it in{' '}
                <Link to="/settings/categorising" className={LINK}>Settings › Categorising</Link>, then use Categorise again on Statements.
              </p>
            )}
            {noModel && (
              <p className="text-muted">
                No model is connected, so only your rules and remembered payees were used.{' '}
                {leftByOthers === 1 ? '1 transaction is' : `${leftByOthers} transactions are`} left for you to categorise. You can connect one in{' '}
                <Link to="/settings/categorising" className={LINK}>Settings › Categorising</Link>.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" onClick={goToMonth}>See the month</Button>
              {needYou > 0 && <Button as={Link} to="/check">Check {needYou === 1 ? 'it' : 'them'}</Button>}
            </div>
          </div>
        )}

        {/* A label around the real file input, so it is a tab stop that opens the picker from the
            keyboard, and the whole zone takes a click or a drop. Once files are chosen it is a
            small button for more. */}
        <label
          onDragOver={e => { e.preventDefault(); if (!removable) setDragOver(true) }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { if (removable) e.preventDefault(); else onDrop(e) }}
          className={cx(
            'relative flex flex-col items-center justify-center text-center transition-colors duration-base',
            'has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent',
            empty
              ? 'min-h-[27rem] gap-2.5 rounded-panel border-[1.5px] border-dashed px-6 py-8 max-nav:min-h-[22rem]'
              : 'min-h-11 self-start rounded-control bg-raised px-4 font-medium text-ink',
            removable
              ? 'cursor-not-allowed border-border-strong bg-raised'
              : dragOver ? 'cursor-pointer border-accent bg-tint' : cx('cursor-pointer hover:bg-hover', empty && 'border-control'),
          )}
        >
          {!empty ? 'Add another file' : (
            <>
              <FileUp size={44} strokeWidth={1.25} aria-hidden="true" className={removable ? 'text-faint' : 'text-accent'} />
              {removable ? (
                <span className="text-muted">Remove the sample data to add your own statements</span>
              ) : (
                <>
                  <span className="text-[1.625rem] font-medium tracking-[-0.015em] text-ink max-nav:text-[1.3125rem]">Drop your statement here</span>
                  <span className="text-muted">We read every transaction and categorise it for you.</span>
                  <span aria-hidden="true" className="mt-3 inline-flex h-11 items-center rounded-control bg-accent px-5 font-semibold text-on-accent">Choose a file</span>
                </>
              )}
            </>
          )}
          <input
            ref={dropRef}
            type="file"
            aria-label={empty ? 'Choose a file' : 'Add another file'}
            accept=".pdf,.csv,.xlsx,.xls,application/pdf,text/csv"
            multiple
            onChange={onFileChange}
            disabled={removable}
            className="sr-only"
          />
        </label>

        {/* Said before a file goes in; what is said at the end speaks for itself. */}
        {!hosted && !noModel && !modelError && !earlier && <ModelLine />}

        {empty && !hosted && !removable && (
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-1">
            <details className="min-w-0 text-muted">
              <summary className="min-h-11 w-fit cursor-pointer content-center rounded-control">What can be added?</summary>
              <ul className="list-disc space-y-1.5 pl-5 text-sm marker:text-faint">
                <li>Statements from any bank, when the PDF has a running-balance column. Not scans or photos.</li>
                <li>Any date range, a mid-month download included. Transactions you already have are skipped, so statements can overlap.</li>
                <li>Spreadsheets (CSV, XLSX, XLS) from any bank. A new layout asks what each column is, and the next file like it goes in by itself.</li>
                <li>Password-protected PDFs. You are asked for the password, which is never stored.</li>
              </ul>
            </details>
            {!hasData && <Button variant="ghost" className="max-sm:-ml-4" onClick={loadDemoData} loading={seeding}>Try it with sample data</Button>}
          </div>
        )}
      </div>
    </Page>
  )
}
