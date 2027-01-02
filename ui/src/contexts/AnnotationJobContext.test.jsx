import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { renderHook, act } from '@testing-library/react'

// The server as this tab sees it: the jobs at work or in line, the one at work first.
// A test moves it on between polls. `gone` is a server that does not answer.
const { server, real: errors, api } = vi.hoisted(() => {
  const server = { jobs: [], ended: {}, gone: false, calls: 0 }
  const answer = value => (server.gone ? Promise.reject(new TypeError('Failed to fetch')) : Promise.resolve(value()))
  const real = {}
  return {
    server, real,
    api: {
      get: vi.fn(path => {
        if (path === '/annotations/jobs?active=1') { server.calls++; return answer(() => server.jobs.map(j => ({ ...j }))) }
        const id = path.split('/').at(-1)
        const found = server.jobs.find(j => j.id === id) ?? server.ended[id]
        if (!found && !server.gone) return Promise.reject(Object.assign(new real.ApiError(404, 'This run is no longer there.')))
        return answer(() => ({ ...found }))
      }),
      post: vi.fn(),
    },
  }
})
vi.mock('../lib/api.js', async importOriginal => {
  const real = await importOriginal()
  Object.assign(real.api, api)
  errors.ApiError = real.ApiError
  return real
})

import { AnnotationJobProvider, useAnnotationJob } from './AnnotationJobContext.jsx'
import { JobBusyError } from '../lib/api.js'
import { announceUndone } from '../lib/undone.js'

const wrapper = ({ children }) => <AnnotationJobProvider>{children}</AnnotationJobProvider>
const job = (id, extra = {}) => ({ id, kind: 'annotate', status: 'running', processed: 0, total: 0, statement_id: `s-${id}`, ...extra })
const second = (n = 1) => act(() => vi.advanceTimersByTimeAsync(n * 1000))
const end = (id, { status = 'completed', ...rest } = {}) => {
  const at = server.jobs.find(j => j.id === id)
  server.jobs = server.jobs.filter(j => j.id !== id)
  if (server.jobs[0]) server.jobs[0].status = 'running'
  server.ended[id] = { ...at, status, processed: at.total, result: {}, ...rest }
}

// Every value the provider gave out, so a test can look for a flicker between two polls.
async function watching() {
  const seen = []
  const hook = renderHook(() => { const value = useAnnotationJob(); seen.push(value); return value }, { wrapper })
  await second(0)
  return { now: () => hook.result.current, seen }
}

describe('AnnotationJobProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] })
    Object.assign(server, { jobs: [], ended: {}, gone: false, calls: 0 })
    api.post.mockReset()
  })
  afterEach(() => vi.useRealTimers())

  const start = (id, attached = false) => api.post.mockResolvedValue({ job_id: id, kind: 'annotate', statement_id: `s-${id}`, attached })

  it('refuses a second run while one is tracked, without touching its card', async () => {
    const { now } = await watching()
    server.jobs = [job('a', { processed: 1, total: 4 })]
    start('a')
    let first
    act(() => { first = now().startAnnotation({ statement_id: 's-a' }) })
    await second()
    expect(now().job).toMatchObject({ status: 'running', processed: 1 })

    await expect(now().startAnnotation({ statement_id: 's-b' })).rejects.toBeInstanceOf(JobBusyError)
    expect(api.post).toHaveBeenCalledTimes(1)
    expect(now().job.processed).toBe(1)

    end('a', { result: { total_processed: 4 } })
    await second()
    await expect(first).resolves.toEqual({ total_processed: 4 })
    expect(now().job).toBeNull()
    // Whoever started it says how it went.
    expect(now().ended).toBeNull()
  })

  it('refuses a run while a re-attached job (e.g. after reload) is tracked, and does not call it categorising', async () => {
    server.jobs = [job('re', { kind: 'reembed', processed: 5, total: 9 })]
    const { now } = await watching()
    expect(now().job.kind).toBe('reembed')
    await second(3)
    expect(now().run).toBeNull()
    await expect(now().startAnnotation({})).rejects.toThrow('Matching is being updated')
    expect(api.post).not.toHaveBeenCalled()
    end('re')
    await second()
    expect(now().job).toBeNull()
    expect(now().ended).toBeNull()
  })

  it('counts statements queued behind each other as one run, with no gap between them', async () => {
    const { now, seen } = await watching()
    server.jobs = [job('a', { processed: 2, total: 30 })]
    act(() => { now().watchJobs() })
    await second(3)
    expect(now().run).toMatchObject({ done: 2, total: 30, shown: true })

    // Another file lands while the first is being categorised.
    server.jobs.push(job('b', { status: 'queued', total: 20 }))
    act(() => { now().watchJobs() })
    await second(0)
    expect(now().run).toMatchObject({ done: 2, total: 50 })

    const from = seen.length
    end('a')
    await second()
    expect(now().job.id).toBe('b')
    server.jobs[0].processed = 5
    await second()
    expect(now().run).toMatchObject({ done: 35, total: 50 })
    expect(seen.slice(from).every(v => v.job && v.run?.shown)).toBe(true)
    expect(now().ended).toBeNull()

    end('b')
    await second()
    expect(now()).toMatchObject({ job: null, run: null, ended: { shown: true, failed: false, stopped: false } })
  })

  it.each([[0, 0], [1, 30]])('never shows a run that is over in about two seconds (%i done at the first look)', async (processed, total) => {
    const { now, seen } = await watching()
    server.jobs = [job('a', { processed, total })]
    act(() => { now().watchJobs() })
    await second(1.5)
    end('a')
    await second(2)
    expect(now().job).toBeNull()
    expect(seen.some(v => v.run?.shown)).toBe(false)
    expect(now().ended).toMatchObject({ shown: false })
  })

  it('goes on with a run found at work after a reload, and says the time left once the pace is steady', async () => {
    server.jobs = [job('a', { processed: 40, total: 180 })]
    const { now } = await watching()
    await second(3)
    expect(now().run).toMatchObject({ done: 40, total: 180, shown: true, left: null })
    for (let s = 0; s < 30; s++) {
      if (s % 3 === 0) server.jobs[0].processed++
      await second()
    }
    expect(now().run).toMatchObject({ done: 50, left: 7 }) // 130 left at 3 seconds each: 6.5 minutes
  })

  it('finds the run again when the app was restarted under it', async () => {
    server.jobs = [job('a', { processed: 11, total: 31 })]
    const { now } = await watching()
    await second(3)
    server.gone = true
    await second(8)
    expect(now()).toMatchObject({ job: null, run: null, ended: null })

    server.gone = false
    server.jobs = [job('a', { processed: 1, total: 20 })]
    await second(5)
    expect(now().run).toMatchObject({ done: 1, total: 20, shown: true })
  })

  it('tells the end of a run that ended while the app did not answer', async () => {
    server.jobs = [job('a', { processed: 11, total: 31 })]
    const { now } = await watching()
    await second(3)
    server.gone = true
    await second(8)
    end('a')
    server.gone = false
    await second(5)
    expect(now()).toMatchObject({ job: null, run: null, ended: { shown: true, failed: false } })
  })

  it('follows a run started by hand through a restart, and answers whoever started it', async () => {
    const { now } = await watching()
    server.jobs = [job('a', { processed: 3, total: 20 })]
    start('a')
    let run
    act(() => { run = now().startAnnotation({ statement_id: 's-a' }) })
    await second(3)
    expect(now().run.shown).toBe(true)
    server.gone = true
    await second(10)
    expect(now().run).toBeNull()
    server.gone = false
    server.jobs = [job('a', { processed: 1, total: 17 })]
    await second(5)
    expect(now().run).toMatchObject({ done: 1, total: 17, shown: true })
    end('a', { result: { total_processed: 17 } })
    await second()
    await expect(run).resolves.toEqual({ total_processed: 17 })
  })

  it('no longer counts a statement deleted while it waits', async () => {
    server.jobs = [job('a', { processed: 5, total: 20 }), job('b', { status: 'queued', total: 30 })]
    const { now } = await watching()
    await second(3)
    expect(now().run).toMatchObject({ done: 5, total: 50 })
    server.jobs.pop()
    act(() => { now().watchJobs() })
    await second()
    expect(now().run).toMatchObject({ done: 5, total: 20 })
    end('a')
    await second(2)
    expect(now().ended).toMatchObject({ shown: true, failed: false })
  })

  it('ends without a word when every statement that waited behind a download is deleted', async () => {
    server.jobs = [job('dl', { kind: 'model_download', processed: 1, total: 9 }), job('a', { status: 'queued', total: 31 })]
    const { now } = await watching()
    await second(4)
    expect(now().run).toMatchObject({ behind: 'model_download', total: 31, shown: true })
    server.jobs.pop()
    act(() => announceUndone({ ids: ['c'], transactions: [] }))
    await second(0)
    expect(now().run).toBeNull()
    await second(3)
    expect(now().run).toBeNull()
    end('dl')
    await second(2)
    expect(now()).toMatchObject({ job: null, run: null, ended: null })
  })

  it('ends without a word when the statement it follows is deleted before its turn', async () => {
    server.jobs = [job('a', { status: 'queued', total: 31 })]
    const { now } = await watching()
    await second(4)
    server.jobs = []
    await second(2)
    expect(now()).toMatchObject({ job: null, run: null, ended: null })
  })

  it('says while the app does not answer', async () => {
    server.jobs = [job('a', { processed: 11, total: 31 })]
    const { now } = await watching()
    await second(3)
    expect(now().away).toBe(false)
    server.gone = true
    await second(8)
    expect(now().away).toBe(true)
    server.gone = false
    await second(5)
    expect(now().away).toBe(false)
  })

  it('still says when a run could not be started at all', async () => {
    const { now } = await watching()
    api.post.mockRejectedValue(new TypeError('Failed to fetch'))
    let error
    await act(async () => { error = await now().startAnnotation({}).catch(e => e) })
    expect(error).toBeInstanceOf(TypeError)
    expect(now().job).toBeNull()
  })

  it('counts a statement that lands while another kind of job is already at work', async () => {
    server.jobs = [job('dl', { kind: 'model_download', processed: 1, total: 9 })]
    const { now } = await watching()
    await second(5)
    expect(now().run).toBeNull()
    server.jobs.push(job('a', { status: 'queued', total: 31 }))
    act(() => { now().watchJobs() })
    await second(3)
    expect(now().run).toMatchObject({ behind: 'model_download', done: 0, total: 31, shown: true })
  })

  it('lets the corner stay empty for a moment after a page with the large line is left', async () => {
    const { now } = await watching()
    let release
    act(() => { release = now().holdLine() })
    expect(now().lineShown).toBe(true)
    act(() => release())
    expect(now().lineShown).toBe(true)
    await second(2)
    expect(now().lineShown).toBe(false)
  })

  it('says what categorising waits for while another kind of job is at work', async () => {
    server.jobs = [job('dl', { kind: 'model_download', processed: 1, total: 9 }), job('a', { status: 'queued', total: 31 })]
    const { now } = await watching()
    await second(3)
    expect(now().job.kind).toBe('model_download')
    expect(now().run).toMatchObject({ behind: 'model_download', done: 0, total: 31, shown: true, slow: false })
    await second(60)
    expect(now().run.slow).toBe(false)
    end('dl')
    await second()
    expect(now().run).toMatchObject({ behind: null, total: 31 })
  })

  it.each([
    ['the model stopped answering', { result: { llm_error: 'connection refused' } }, { stopped: true, failed: false }],
    ['similar ones could not be matched', { result: { matching_failed: true } }, { matchingFailed: true, stopped: false }],
    ['the run failed', { status: 'failed', error: 'disk full' }, { stopped: false, failed: true }],
  ])('says at the end that %s', async (_name, how, expected) => {
    server.jobs = [job('a', { processed: 3, total: 30 })]
    const { now } = await watching()
    await second(3)
    end('a', how)
    await second()
    expect(now().ended).toMatchObject({ shown: true, ...expected })
  })

  it.each([
    ['left some', { llm_failed: 4 }, true],
    ['left none', { llm_failed: 0, low_confidence: 0 }, false],
  ])('keeps a switch of model apart from a model that failed, when it %s', async (_name, left, kept) => {
    server.jobs = [job('a', { processed: 3, total: 30 })]
    const { now } = await watching()
    await second(3)
    const result = { ai_active: true, llm_error: 'another choice was made', model_changed: 'other', ...left }
    end('a', { result })
    await second()
    expect(now().ended).toMatchObject({ stopped: false, earlier: kept ? result : null })
  })

  it('keeps following what is queued behind a run started by hand', async () => {
    const { now } = await watching()
    server.jobs = [job('a', { processed: 1, total: 2 }), job('q', { status: 'queued', total: 8 })]
    start('a')
    let run
    act(() => { run = now().startAnnotation({ statement_id: 's-a' }) })
    await second(0)
    end('a')
    await second()
    await run
    await second(0)
    expect(now().job.id).toBe('q')
  })
})
