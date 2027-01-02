import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from '../test/router.jsx'
import { addReport } from '../contexts/AddQueueContext.jsx'
import AddedNote from './AddedNote.jsx'

const entry = (name, status) => ({ file: { name }, status })
const show = (...entries) => render(<MemoryRouter><AddedNote added={addReport(entries)} /></MemoryRouter>)

describe('the note about files that wait for the person', () => {
  it('says that a locked one needs its password', () => {
    show(entry('nov.pdf', 'locked'))
    expect(screen.getByText(/nov\.pdf is locked and needs its password\./)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Enter it' })).toHaveAttribute('href', '/add')
  })

  it('keeps its words for a spreadsheet, also beside a locked one', () => {
    show(entry('export.csv', 'needs'), entry('nov.pdf', 'locked'))
    expect(screen.getByText(/export\.csv asks a question before it can be added\. nov\.pdf is locked/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Answer it' })).toHaveAttribute('href', '/add')
  })
})
