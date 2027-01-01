import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { PrivacyProvider } from '../contexts/PrivacyContext.jsx'
import ShellActions from './ShellActions.jsx'

describe('ShellActions', () => {
  // By touch, not by width: a narrow window on a computer still has a keyboard.
  it('leaves the list of shortcuts out on a touch screen, and nothing else', () => {
    render(<PrivacyProvider><ShellActions className="flex" /></PrivacyProvider>)
    expect(screen.getByRole('button', { name: 'Keyboard shortcuts' })).toHaveClass('pointer-coarse:hidden')
    for (const name of ['Search', 'Hide amounts']) {
      expect(screen.getByRole('button', { name })).not.toHaveClass('pointer-coarse:hidden')
    }
  })
})
