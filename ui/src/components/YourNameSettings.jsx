import { useState } from 'react'
import YourNameFields from './YourNameFields.jsx'
import { Button, InlineError, Skeleton } from './ui'
import { couldnt } from '../lib/errors.js'
import { useYourName } from '../lib/useYourName.js'

export default function YourNameSettings() {
  const form = useYourName()
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState(null)

  async function submit(event) {
    event.preventDefault()
    if (saving || !form.changed) return
    setSaving(true)
    setFailure(null)
    try {
      await form.save()
    } catch (e) {
      setFailure(e)
    } finally {
      setSaving(false)
    }
  }

  return (
    <section aria-labelledby="your-name-title">
      <h2 id="your-name-title" className="mb-3 text-base font-medium text-ink">Your name</h2>
      {form.error ? <InlineError what="your name" error={form.error} onRetry={form.reload} />
        : !form.you ? <Skeleton lines={3} label="Loading your name" />
          : (
            <form onSubmit={submit} className="max-w-xl space-y-4">
              <YourNameFields form={form} />
              {failure && <p role="alert" className="text-sm text-negative">{couldnt('save your name', failure)}</p>}
              {/* Off, and still holding the keyboard after a save. */}
              <Button type="submit" variant="primary" loading={saving} aria-disabled={saving || !form.changed || undefined}>Save</Button>
            </form>
          )}
    </section>
  )
}
