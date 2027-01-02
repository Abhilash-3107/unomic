import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { render, screen, within, waitFor, fireEvent, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useLocation } from 'react-router-dom'
import { MemoryRouter } from '../../test/router.jsx'
import { chatServer, NO_MODEL, READY } from '../../test/chatServer.js'
import { PrivacyProvider } from '../../contexts/PrivacyContext.jsx'
import { ToastProvider } from '../../contexts/ToastContext.jsx'
import { LedgerProvider } from '../../contexts/LedgerContext.jsx'
import { ChatProvider } from '../../contexts/ChatContext.jsx'
import Sidebar from '../Sidebar.jsx'
import BottomBar from '../BottomBar.jsx'
import CommandPalette from '../CommandPalette.jsx'
import { SEEN_MS } from '../ApprovalPrompt.jsx'
import ChatPanel from './ChatPanel.jsx'
import { Drawer } from '../ui'

beforeEach(() => {
  window.matchMedia = query => ({ matches: true, media: query, addEventListener: () => {}, removeEventListener: () => {} })
})
afterEach(() => { vi.unstubAllGlobals(); delete window.matchMedia })

function Where() {
  return <p data-testid="where">{useLocation().pathname}</p>
}

async function app(children, path = '/month') {
  render(
    <PrivacyProvider>
      <ToastProvider>
        <ChatProvider>
          <LedgerProvider>
            <MemoryRouter initialEntries={[path]}>
              <Where />
              {children}
              <ChatPanel />
            </MemoryRouter>
          </LedgerProvider>
        </ChatProvider>
      </ToastProvider>
    </PrivacyProvider>,
  )
  await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

const links = name => within(screen.getByRole('navigation', { name })).queryAllByRole('link').map(a => a.textContent)
const palette = () => fireEvent.keyDown(window, { key: 'k', metaKey: true })
const options = () => within(screen.getByRole('listbox')).getAllByRole('option').map(o => o.textContent)

describe('the menu', () => {
  it('has Ask Solon after Transactions, and recent chats only on its screen', async () => {
    chatServer({ conversations: [{ id: 'a', title: 'Food', updated_at: '' }] })
    await app(<Sidebar />)
    expect(links('Main')).toEqual(['This month', 'Transactions', 'Ask Solon', 'Statements', 'Money Map', 'People', 'Settings'])
    expect(screen.queryByTestId('recent')).toBeNull()
    fireEvent.click(screen.getByRole('link', { name: 'Ask Solon' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Open full' }))
    expect(within(screen.getByTestId('recent')).getByRole('link', { name: 'Food' })).toHaveAttribute('href', '/ask/a')
  })

  it('opens Solon beside the page, and closing it gives the keyboard back to the menu', async () => {
    chatServer()
    await app(<Sidebar />)
    const link = screen.getByRole('link', { name: 'Ask Solon' })
    await userEvent.click(link)
    expect(screen.getByRole('complementary', { name: 'Ask Solon' })).toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/month')
    await userEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('complementary', { name: 'Ask Solon' })).toBeNull()
    expect(link).toHaveFocus()
  })

  it('leaves a press that asks for a new tab to the browser', async () => {
    chatServer()
    await app(<Sidebar />)
    const link = screen.getByRole('link', { name: 'Ask Solon' })
    expect(link).toHaveAttribute('href', '/ask')
    let taken
    window.addEventListener('click', event => { taken = event.defaultPrevented; event.preventDefault() }, { once: true })
    fireEvent.click(link, { metaKey: true })
    expect(taken).toBe(false)
    expect(screen.queryByRole('complementary', { name: 'Ask Solon' })).toBeNull()
  })

  it.each(['no_model', 'not_checked', 'checking', 'not_passed'])('has it when the state is %s', async state => {
    chatServer({ status: state === 'no_model' ? NO_MODEL : { ...READY, state } })
    await app(<><Sidebar /><BottomBar /></>)
    expect(screen.getAllByRole('link', { name: 'Ask Solon' })).toHaveLength(2)
  })

  it('has it in the bar along the bottom in place of Money Map, which moves to More', async () => {
    chatServer()
    await app(<BottomBar />)
    expect(links('Main')).toEqual(['This month', 'Transactions', 'Ask Solon'])
    await userEvent.click(screen.getByRole('button', { name: 'More' }))
    expect(links('More screens')).toEqual(['Statements', 'Money Map', 'People', 'Settings'])
  })
})

describe('Cmd K', () => {
  it('lists Ask Solon last, and first when nothing else matches, sending what was typed to the panel', async () => {
    const server = chatServer()
    await app(<CommandPalette />)
    palette()
    expect(options()[0]).toBe('This month')
    expect(options().at(-1)).toBe('Ask Solon')
    await userEvent.keyboard('how much on food')
    expect(options()).toEqual(['Ask Solon: "how much on food"'])
    await userEvent.keyboard('{Enter}')
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'how much on food', mode: 'ask' })
    const panel = screen.getByRole('complementary', { name: 'Ask Solon' })
    // The conversation is loaded with the chat.
    const box = await within(panel).findByRole('textbox')
    await waitFor(() => expect(box).toHaveFocus())
    expect(panel).toHaveTextContent('how much on food')
  })

  it('keeps Enter for a page whose name is being typed', async () => {
    const server = chatServer()
    await app(<CommandPalette />)
    palette()
    await userEvent.keyboard('money')
    expect(options()).toEqual(['Money Map', 'Ask Solon: "money"'])
    await userEvent.keyboard('{Enter}')
    expect(screen.getByTestId('where')).toHaveTextContent('/money-map')
    expect(server.turns).toHaveLength(0)
  })

  it('asks nothing when Enter is pressed before the search finds someone', async () => {
    const server = chatServer()
    server.found['/people'] = [{ id: 'p', name: 'Quentin', upi: 'q@x' }]
    await app(<CommandPalette />)
    palette()
    await userEvent.keyboard('quen{Enter}')
    await waitFor(() => expect(options()).toHaveLength(2))
    expect(options()[0]).toContain('Quentin')
    expect(options()[1]).toBe('Ask Solon: "quen"')
    expect(server.turns).toHaveLength(0)
  })

  it('opens the panel with nothing typed', async () => {
    const server = chatServer()
    await app(<CommandPalette />)
    palette()
    await userEvent.click(screen.getByRole('option', { name: 'Ask Solon' }))
    expect(screen.getByRole('complementary', { name: 'Ask Solon' })).toBeInTheDocument()
    expect(server.turns).toHaveLength(0)
  })

  it('keeps the question in the box until the person has agreed', async () => {
    const server = chatServer({ status: { ...READY, consent_needed: true } })
    await app(<CommandPalette />)
    palette()
    await userEvent.keyboard('how much on food{Enter}')
    expect(server.turns).toHaveLength(0)
    expect(await screen.findByRole('textbox', { name: 'Your question' })).toHaveValue('how much on food')
    await act(async () => { await new Promise(r => setTimeout(r, SEEN_MS + 20)) })
    await userEvent.click(screen.getByRole('button', { name: 'Agree and continue' }))
    await waitFor(() => expect(server.turns).toHaveLength(1))
    expect(server.sent('POST /chat/conversations/c1/messages')[0].body).toEqual({ text: 'how much on food', mode: 'ask' })
  })

  it('opens it with no model, and keeps the words until there is one', async () => {
    const server = chatServer({ status: NO_MODEL })
    await app(<CommandPalette />)
    palette()
    await userEvent.keyboard('how much on food{Enter}')
    const panel = await screen.findByRole('complementary', { name: 'Ask Solon' })
    expect(await within(panel).findByText(NO_MODEL.reason)).toBeInTheDocument()
    expect(server.sent('POST /chat/conversations')).toHaveLength(0)
    server.status = { ...READY }
    await act(async () => { window.dispatchEvent(new Event('focus')) })
    expect(await within(panel).findByRole('textbox', { name: 'Your message' })).toHaveValue('how much on food')
    expect(server.turns).toHaveLength(0)
  })

  it('does not offer it over a dialog, which the panel would be behind', async () => {
    chatServer()
    await app(<><Drawer open title="Payment" onClose={() => {}}>x</Drawer><CommandPalette /></>)
    palette()
    await userEvent.keyboard('food')
    expect(screen.queryByText(/^Ask Solon/)).toBeNull()
  })
})
