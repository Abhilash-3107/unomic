import { Button } from '../ui'
import { useChat } from '../../contexts/ChatContext.jsx'
import { useOpenAsk } from '../../lib/useOpenAsk.js'
import { useSideMenu } from '../../lib/useSideMenu.js'

function Ask() {
  const openAsk = useOpenAsk()
  return (
    <Button
      data-ask-button
      // Not every browser focuses a clicked button, and focus returns to what had it.
      onClick={event => {
        event.currentTarget.focus()
        openAsk()
      }}
      data-print-hide
      className="print:hidden"
    >
      Ask Solon
    </Button>
  )
}

// Not while the panel is open beside the page, which has its own way to close.
export default function AskButton() {
  const { panelOpen } = useChat()
  const wide = useSideMenu()
  return panelOpen && wide ? null : <Ask />
}
