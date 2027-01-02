import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'

const { jobCtx } = vi.hoisted(() => ({ jobCtx: { run: null } }))
vi.mock('../contexts/AnnotationJobContext.jsx', () => ({ useAnnotationJob: () => jobCtx }))

import AnnotationProgress from './AnnotationProgress.jsx'

const ANNOTATE = { kind: 'annotate', status: 'running', processed: 3, total: 20 }
const show = (job, props = {}) => <MemoryRouter><AnnotationProgress job={job} {...props} /></MemoryRouter>
const running = (done, total, extra = {}) => ({ done, total, left: null, slow: false, behind: null, shown: true, ...extra })

describe('AnnotationProgress', () => {
  beforeEach(() => { jobCtx.run = null })

  it('renders nothing when no job is running', () => {
    render(show(null))
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it.each([['needs', 'Open to answer.'], ['locked', 'Open to answer.'], ['failed', 'Open to see why.']])('says what opening is for when a file is %s', (status, words) => {
    render(<MemoryRouter><AnnotationProgress job={null} files={[{ status }]} /></MemoryRouter>)
    expect(screen.getByRole('link', { name: /1 file needs you/ })).toHaveTextContent(words)
  })

  it('counts every statement in line, with the time left, and links to the ledger', () => {
    jobCtx.run = running(40, 120, { left: 6 })
    render(show(ANNOTATE))
    expect(screen.getByRole('link', { name: /categorising your transactions/i })).toHaveAttribute('href', '/transactions')
    expect(screen.getByText('40 of 120')).toBeInTheDocument()
    expect(screen.getByText('about 6 minutes left')).toBeInTheDocument()
  })

  it('shows nothing for categorising that is over in a moment', () => {
    jobCtx.run = running(0, 20, { shown: false })
    render(show(ANNOTATE))
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('names a re-embed for what it is, not "sorting"', () => {
    render(show({ kind: 'reembed', status: 'running', processed: 544, total: 668 }))
    expect(screen.getByRole('link', { name: /updating matching/i })).toHaveAttribute('href', '/settings/categorising')
    expect(screen.queryByText(/sorting/i)).not.toBeInTheDocument()
  })

  it('names a model download, in megabytes of the whole file, and leads to the AI settings', () => {
    render(show({ kind: 'model_download', status: 'running', processed: 1288490189, total: 2899102925 }))
    expect(screen.getByRole('link', { name: /downloading the ai model/i })).toHaveAttribute('href', '/settings/categorising')
    expect(screen.getByText('1.2 GB of 2.7 GB')).toBeInTheDocument()
    expect(screen.queryByText(/sorting/i)).not.toBeInTheDocument()
  })

  it('does not crash the app for a job kind it has never heard of', () => {
    render(show({ kind: 'something_new', status: 'running', processed: 1, total: 4 }))
    expect(screen.getByRole('link', { name: /working in the background/i })).toBeInTheDocument()
    expect(screen.getByText('1 of 4')).toBeInTheDocument()
  })

  it('is a progress bar to a screen reader, with its value, and none while the batch is not yet counted', () => {
    jobCtx.run = running(40, 160)
    const { rerender } = render(show(ANNOTATE))
    const bar = screen.getByRole('progressbar', { name: 'Categorising your transactions' })
    expect(bar).toHaveAttribute('aria-valuenow', '25')
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')

    jobCtx.run = running(0, 0)
    rerender(show(ANNOTATE))
    expect(screen.getByRole('progressbar', { name: 'Categorising your transactions' })).not.toHaveAttribute('aria-valuenow')
  })

  it('on a phone says how long is left in place of the count, once that is known', () => {
    jobCtx.run = running(12, 40, { left: 6 })
    const { container } = render(show(ANNOTATE, { slim: true }))
    expect(container.querySelector('a')).toHaveTextContent(/^Categorising, about 6 minutes left$/)
  })

  it('on a phone is one line in the flow of the screen, with its count and a progress bar', () => {
    jobCtx.run = running(12, 40)
    const { container } = render(show(ANNOTATE, { slim: true }))
    const line = container.querySelector('a')
    expect(line).toHaveTextContent('Categorising your transactions12 of 40')
    expect(line.className).not.toMatch(/\bfixed\b/)
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '30')
  })

  it('floating, says how much room it takes, for as long as it is there', () => {
    const room = () => document.documentElement.style.getPropertyValue('--progress-space')
    const download = { kind: 'model_download', status: 'running', processed: 1, total: 4 }
    const { rerender, unmount } = render(show(download))
    expect(room()).toBe('20px')
    rerender(show(download, { slim: true }))
    expect(room()).toBe('')
    rerender(show(download))
    rerender(show(null))
    expect(room()).toBe('')
    rerender(show(download))
    unmount()
    expect(room()).toBe('')
  })
})
