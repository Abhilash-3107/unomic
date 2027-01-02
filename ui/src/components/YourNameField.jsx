import { Field, Input } from './ui'

// Their name, as useYourName holds it: on the first page, and in Settings.
export default function YourNameField({ form, autoFocus = false }) {
  return (
    <Field label="Your full name" hint="It helps us recognise transfers between your own accounts.">
      <Input autoFocus={autoFocus} autoComplete="name" maxLength={80} value={form.name} onChange={e => form.setName(e.target.value)} />
    </Field>
  )
}
