import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { appeared } from './strayPress.js'

// One press and its click at a place, `after` ms from the last thing.
function press(x, y, after = 0) {
  vi.advanceTimersByTime(after)
  const at = { clientX: x, clientY: y, bubbles: true, cancelable: true }
  document.body.dispatchEvent(new MouseEvent('pointerdown', at))
  document.body.dispatchEvent(new MouseEvent('click', { ...at, detail: 1 }))
}

describe('a press just after something came or went under the pointer', () => {
  const clicked = vi.fn()
  let clock = 0
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout'] })
    vi.advanceTimersByTime(clock += 10_000) // each test starts after the one before it
    clicked.mockReset()
    document.body.addEventListener('click', clicked)
  })
  afterEach(() => { document.body.removeEventListener('click', clicked); vi.useRealTimers() })

  it.each([90, 200, 350, 480])('is for nothing in the same place, %d ms later', after => {
    press(100, 100)
    appeared()
    press(104, 98, after)
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it('counts from the change and not from the press before it, as on a slow save', () => {
    press(100, 100)
    vi.advanceTimersByTime(900)
    appeared()
    press(100, 100, 300)
    expect(clicked).toHaveBeenCalledTimes(1)
  })

  it('counts later, or somewhere else, or where nothing changed', () => {
    press(100, 100)
    press(100, 100, 200)
    press(100, 100, 200)
    appeared()
    press(300, 100, 100)
    press(300, 100, 520)
    expect(clicked).toHaveBeenCalledTimes(5)
  })

  it('leaves two presses alone that are both elsewhere, in one place', () => {
    press(100, 100)
    appeared()
    press(300, 100, 100)
    press(300, 100, 100)
    expect(clicked).toHaveBeenCalledTimes(3)
  })
})
