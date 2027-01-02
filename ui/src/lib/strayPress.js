// The second press of a double click, or of a slow double tap, can land on what the first one
// brought under the pointer. A box that comes or goes says so here, and for a moment a press in
// the place of the one that did it is for nothing. By time and place, not by the click count: a
// tap has none, and quick presses that each mean something are left alone.
const MOMENT = 500
const SAME_PLACE = 40 // px: a finger does not come down twice on one point

let last = null // where the latest press was
let change = { at: -Infinity, place: null }
let stray = false

export const appeared = () => { change = { at: performance.now(), place: last } }

window.addEventListener('pointerdown', e => {
  const { clientX: x, clientY: y } = e
  const { at, place } = change
  // A press with no place is a script's or a screen reader's.
  stray = performance.now() - at < MOMENT && Boolean(x || y)
    && place != null && Math.hypot(x - place.x, y - place.y) < SAME_PLACE
  last = { x, y }
}, true)
// It does not take the keyboard either.
window.addEventListener('mousedown', e => { if (stray) e.preventDefault() }, true)
window.addEventListener('click', e => {
  if (!stray || !e.detail) return
  stray = false
  e.preventDefault()
  e.stopPropagation()
}, true)
