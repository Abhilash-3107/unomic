import { Field, Input } from './ui'

// The two names, as useYourName holds them: on the first page, and in Settings.
export default function YourNameFields({ form, autoFocus = false }) {
  return (
    <div className="space-y-6">
      <Field label="What should we call you?">
        <Input autoFocus={autoFocus} autoComplete="name" maxLength={80} value={form.name} onChange={e => form.setName(e.target.value)} />
      </Field>
      <Field label="Your name as your bank prints it" hint="Your full name, as on your statement. It helps us recognise transfers between your own accounts.">
        <Input autoComplete="off" maxLength={80} value={form.bankName} onChange={e => form.setBankName(e.target.value)} />
      </Field>
    </div>
  )
}
