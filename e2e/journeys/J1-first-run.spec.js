// J1 - First run, load demo data.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test, expect } from '../fixtures.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'
import { figureNear, open, openSettingsView, pressShellButton, openDetails } from '../lib/ui.js'

// The words no screen may use: the list the UI and the server guards read too.
const WORDS = JSON.parse(readFileSync(fileURLToPath(new URL('../../ui/src/lib/bannedWords.json', import.meta.url)), 'utf8'))
const BANNED = WORDS.banned.map((w) => [new RegExp(w.pattern, w.flags), w.use])
const machineWords = (line) => (WORDS.wholeStringsAllowed.includes(line.trim()) ? [] : BANNED.filter(([re]) => re.test(line)).map(([re]) => line.match(re)[0]))

const TO_MYSELF = `Example Bank - Statement of Account (fictional test data)
Account Number,XXXX0000
Statement Period,01/10/2026 - 08/10/2026

Date,Narration,Withdrawal Amt.,Deposit Amt.,Balance
01/10/2026,UPI/SWIGGY/ORDER/400112233/UPI,412.00,,"24,588.00"
05/10/2026,UPI/TARA EXAMPLE NAME/400112236/UPI,"5,000.00",,"19,588.00"
`
const asked = (stub) => stub.requests.filter((r) => r.path !== '/api/tags' && r.path !== '/api/ps').map((r) => r.path)

test.describe('J1 a new ledger asks who you are and which AI to use', () => {
  test.use({ firstRun: true })

  test('by keyboard: the name, then a model, then a statement is categorised by it', async ({ page, app }) => {
    await page.goto('/')
    await expect(page).toHaveURL(/#\/welcome$/)
    await expect(page.getByRole('textbox', { name: 'What should we call you?' })).toBeFocused()
    await page.keyboard.type('Tara')
    await page.keyboard.press('Tab')
    await expect(page.getByRole('textbox', { name: 'Your name as your bank prints it' })).toHaveValue('Tara')
    await page.keyboard.press('End')
    await page.keyboard.type(' Example Name')
    await page.keyboard.press('Enter')

    await expect(page.getByRole('heading', { level: 1, name: 'Which AI should categorise your transactions?' })).toBeFocused()
    expect(await app.api.get('/config/you')).toEqual({ name: 'Tara', bank_name: 'Tara Example Name' })
    await expect(page.getByRole('radio')).toHaveCount(3)
    await expect(page.getByRole('radio', { checked: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Continue' }).focus()
    await page.keyboard.press('Enter')
    // What is missing takes the keyboard: the first of the three. Down is the next.
    await expect(page.getByRole('radio', { name: /^A cloud hosted model/ })).toBeFocused()
    await page.keyboard.press('ArrowDown')
    await expect(page.getByRole('radio', { name: /^On this computer/ })).toBeChecked()
    await page.getByRole('button', { name: 'Continue' }).focus()
    await page.keyboard.press('Enter')

    await expect(page).toHaveURL(/#\/add$/)
    await expect(page.getByText('Categorised by Qwen 3.5 4B, on this computer.')).toBeVisible()
    expect(asked(app.stub), 'what the model was asked before a statement').toEqual([])
    // Nobody set up matching: the built-in one comes with the model, whatever Ollama has.
    expect(await app.api.get('/config/llm')).toMatchObject({ llm_provider: 'ollama', embedding_provider: 'local' })
    const statement = await uploadFixture(app.api)
    expect((await sortedByServer(app.api, statement.id)).llm_annotated).toBeGreaterThan(0)
    // Asked once: the app opens on the month from now on.
    await page.goto('/#/month')
    await page.reload()
    await expect(page).toHaveURL(/#\/month/)
  })

  test('a model that cannot be used is said there, with the way on', async ({ page, app }) => {
    await app.api.put('/config/llm', { ollama_model: 'not-downloaded' })
    await open(page, '/welcome')
    await page.getByRole('button', { name: 'Skip' }).click()
    await page.getByRole('radio', { name: /^On this computer/ }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('alert').filter({ hasText: "This can't be used yet. Ollama does not have it yet." })).toBeVisible()
    await page.getByRole('button', { name: 'Go on anyway' }).click()
    await expect(page.getByText(/^not-downloaded can't be used right now\./)).toBeVisible()
    await page.getByRole('link', { name: 'Change the AI model' }).click()
    await expect(page.getByRole('heading', { name: 'Which AI does the categorising' })).toBeVisible()
  })

  for (const [what, name] of [['the name the bank prints', 'Tara Example Name'], ['a skipped name', '']]) {
    test(`a first statement with a transfer to oneself, and ${what}`, async ({ page, app, tolerate }) => {
      await tolerate(/\/api\/statements\/upload/, 422) // a new spreadsheet asks for its account
      await open(page, '/welcome')
      if (name) {
        await page.getByRole('textbox', { name: 'What should we call you?' }).fill('Tara')
        await page.getByRole('textbox', { name: 'Your name as your bank prints it' }).fill(name)
      }
      await page.getByRole('button', { name: name ? 'Continue' : 'Skip' }).click()
      await page.getByRole('radio', { name: /^No AI model/ }).click()
      await page.getByRole('button', { name: 'Continue' }).click()
      await page.locator('input[type=file]').setInputFiles({ name: 'october.csv', mimeType: 'text/csv', buffer: Buffer.from(TO_MYSELF) })
      await page.getByLabel('Name for the new account').fill('Savings')
      await page.getByLabel('Name for the new account').press('Enter')
      await expect.poll(async () => (await app.api.get('/statements')).length).toBe(1)
      await sortedByServer(app.api, (await app.api.get('/statements'))[0].id)
      expect(await app.api.get('/config/you')).toEqual({ name: name && 'Tara', bank_name: name })

      await open(page, '/check')
      // It waits either way; only the name says why it may be a transfer to oneself.
      await expect(page.getByText(/tara example name/i).first()).toBeVisible()
      await expect(page.getByText('This looks like your own name')).toHaveCount(name ? 1 : 0)
      if (name) return

      // Given later, in Settings: what waits is looked at again.
      await openSettingsView(page, 'Your data')
      const save = page.getByRole('region', { name: 'Your name' }).getByRole('button', { name: 'Save', exact: true })
      await expect(save).toBeDisabled()
      await page.getByRole('textbox', { name: 'What should we call you?' }).fill('Tara')
      await page.getByRole('textbox', { name: 'Your name as your bank prints it' }).fill('Tara Example Name')
      // Save is off while it saves too, so that alone does not say that it is done.
      const saved = page.waitForResponse(r => r.url().endsWith('/api/config/you') && r.request().method() === 'PUT')
      await save.click()
      expect((await saved).ok()).toBe(true)
      await expect(save).toBeDisabled()
      await open(page, '/check')
      await expect(page.getByText('This looks like your own name')).toHaveCount(1)
    })
  }

  test('the sample data needs no answer, and adding a statement afterwards asks', async ({ page, app }) => {
    await page.goto('/#/add')
    await page.getByRole('button', { name: 'Try it with sample data' }).click()
    await expect(page).toHaveURL(/#\/month$/)
    await expect(page.getByRole('region', { name: 'In and out' })).toBeVisible()
    expect((await app.api.get('/config')).model_chosen).toBe(false)
    await page.goto('/#/add')
    await expect(page).toHaveURL(/#\/welcome$/)
    expect(asked(app.stub)).toEqual([])
    await page.getByRole('link', { name: 'Back to the sample data' }).click()
    await expect(page.getByRole('region', { name: 'In and out' })).toBeVisible()
    // Settings leads to the same question, and the rest of it is open.
    await openSettingsView(page, 'Categorising')
    await expect(page.getByText('Nothing is categorised until you choose.')).toBeVisible()
    await page.getByRole('link', { name: 'Choose which AI to use' }).click()
    await expect(page).toHaveURL(/#\/welcome\/ai$/)
  })

  test('Solon says there is no model, leads to the choice and answers after it, and starts anew when all data is deleted', async ({ page, app }) => {
    await app.loadDemo()
    app.stub.chat.script = ({ question }) => ({ text: `Hello to ${question}` })
    const box = page.getByRole('textbox', { name: 'Your message' })
    const panel = page.locator('[data-chat-panel]')
    const choose = async () => {
      await page.getByRole('radio', { name: /^On this computer/ }).click()
      await page.getByRole('button', { name: 'Continue' }).click()
      await expect(page).toHaveURL(/#\/add$/)
    }
    const ask = page.getByRole('button', { name: 'Ask Solon', exact: true })
    await open(page, '/month/2026-10')
    test.skip(!(await ask.isVisible()), 'a narrow screen has no panel beside the page')

    await ask.click()
    await expect(panel.getByText("No AI model is connected, so Solon can't answer yet.")).toBeVisible()
    await expect(box).toHaveCount(0)
    await panel.getByRole('link', { name: 'Add a model' }).click()
    await expect(page).toHaveURL(/#\/welcome\/ai$/)
    await expect(panel).toHaveCount(0)
    await choose()
    // No reload: it is where it was, and takes a question.
    await box.fill('one')
    await box.press('Enter')
    await expect(page.getByTestId('chat-log').getByText('Hello to one')).toBeVisible()

    await page.goto('/#/settings/data')
    await page.getByRole('button', { name: 'Delete all data' }).click()
    const again = page.waitForEvent('load')
    await page.getByRole('dialog').getByRole('button', { name: 'Delete everything' }).click()
    await again
    await page.goto('/#/month')
    await expect(page).toHaveURL(/#\/welcome$/)
    await expect(panel).toHaveCount(0)
    await page.getByRole('button', { name: 'Skip' }).click()
    await choose()
    await ask.click() // the reload closed the panel
    await expect(box).toBeVisible()
    await expect(page.getByText('Hello to one')).toHaveCount(0)
    await box.fill('two')
    await box.press('Enter')
    await expect(page.getByTestId('chat-log').getByText('Hello to two')).toBeVisible()
  })

  test('a model they turn away from while it is checked is never stored', async ({ page, app }) => {
    const statement = await uploadFixture(app.api)
    let letGo
    const held = new Promise((resolve) => { letGo = resolve })
    await page.route('**/api/config/llm/test', async (route) => {
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
    })
    await page.goto('/#/welcome/ai')
    await page.getByRole('radio', { name: /^On this computer/ }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('button', { name: 'Checking…' })).toBeVisible()
    await page.getByRole('radio', { name: /^No AI model/ }).click()
    await expect(page.getByRole('button', { name: 'Continue' })).toBeVisible()
    const answered = page.waitForResponse('**/api/config/llm/test')
    letGo()
    await answered
    await page.waitForTimeout(300)
    await expect(page).toHaveURL(/#\/welcome\/ai$/)
    expect((await app.api.get('/config')).model_chosen).toBe(false)
    expect(asked(app.stub)).toEqual([])

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/#\/add$/)
    expect((await sortedByServer(app.api, statement.id)).ai_active).toBe(false)
    expect(asked(app.stub), 'what the model was asked').toEqual([])
  })

  test('a backup can be restored from it', async ({ page }) => {
    await open(page, '/welcome')
    await page.getByRole('link', { name: 'Restore a backup' }).click()
    await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible()
  })

  test('a statement an assistant added waits for a key that works, and is then categorised by the model', async ({ page, app }) => {
    app.stub.service.key = 'sk-the-right-one'
    const statement = await uploadFixture(app.api)
    await page.goto('/#/check')
    await expect(page).toHaveURL(/#\/welcome$/)
    await page.getByRole('button', { name: 'Skip' }).click()
    await page.getByRole('radio', { name: /^A cloud hosted model/ }).click()
    await page.getByText('Other', { exact: true }).click()
    await page.getByRole('textbox', { name: 'Endpoint' }).fill(`${app.stub.url}/v1`)
    await page.getByRole('textbox', { name: 'API key' }).fill('sk-a-wrong-one')
    await page.getByLabel('Model name').fill('qwen3.5:4b')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page.getByRole('alert').filter({ hasText: "This can't be used yet." })).toContainText('it did not accept the API key')
    await expect(page.getByRole('button', { name: 'Go on anyway' })).toHaveCount(0)
    expect((await app.api.get('/config')).model_chosen).toBe(false)
    expect(await app.api.get(`/transactions?statement_id=${statement.id}&unannotated=true&limit=1000`)).toHaveLength(statement.transaction_count)

    await page.getByRole('textbox', { name: 'API key' }).fill('sk-the-right-one')
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/#\/add$/)
    expect((await sortedByServer(app.api, statement.id)).llm_annotated).toBeGreaterThan(0)
  })

  test('a second tab does not ask once the first has chosen', async ({ page, app }) => {
    await open(page, '/welcome')
    await app.api.put('/config/llm', { llm_provider: 'none' })
    await page.getByRole('button', { name: 'Skip' }).click()
    await expect(page).toHaveURL(/#\/add$/)
  })
})

test.describe('J1 first run', () => {
  test('a fresh app is the drop area for a statement, with demo data as a quiet way to look around', async ({ page }) => {
    await page.goto('/#/month')
    await expect(page).toHaveURL(/#\/add$/)
    await expect(page.getByRole('heading', { level: 1, name: 'Add your bank statement' })).toBeVisible()
    await expect(page.getByText('Drop your statement here')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Try it with sample data' })).toBeVisible()
    await expect(page.getByRole('link', { name: 'Cancel' })).toHaveCount(0)
  })

  test('loading demo data fills the home screen', async ({ page, app }) => {
    await open(page, '/add')
    await page.getByRole('button', { name: 'Try it with sample data' }).click()
    await expect(page).toHaveURL(/#\/month$/)

    const figures = page.getByRole('region', { name: 'In and out' })
    for (const label of ['Came in', 'Spent', 'Left']) {
      await expect(figures.getByText(label, { exact: true })).toBeVisible()
    }
    expect(await figureNear(page, 'Spent'), 'Spent').toBeGreaterThan(0)

    // The counts and accuracy refresh with it: the page does not keep what it fetched when it was empty.
    const { month } = await app.api.get('/insights')
    const { checklist } = await app.api.get(`/months/${month}`)
    expect(checklist.to_confirm.count, 'best guesses of the month in the demo').toBeGreaterThan(0)
    // Checking is offered, in one line with its way in, which counts what has no category too.
    const [guesses, bare] = [checklist.to_confirm.count, checklist.uncategorised.count]
    const says = bare
      ? `${guesses} are our best guess, ${bare} ${bare === 1 ? 'has' : 'have'} no category`
      : `${guesses} transactions are our best guess`
    await expect(page.getByText(says)).toBeVisible()
    await expect(page.getByRole('link', { name: 'Check them' })).toHaveAttribute('href', `#/check?month=${month}`)
  })

  test('Settings > Categories shows no tidy-up warnings', async ({ page, app }) => {
    await app.loadDemo()
    await openSettingsView(page, 'Categories')
    await expect(page.getByText('Rename a subcategory, or merge two.')).toBeVisible()
    await expect(page.getByText('Tidy up')).toHaveCount(0)
  })

  test('demo data is visibly marked once loaded', async ({ page, app }) => {
    await app.loadDemo()
    await open(page, '/month')
    await expect(page.getByText(/demo data|sample data/i).first()).toBeVisible()
  })

  test('the sample has two named accounts, and the monthly move to SBI is a transfer, not spending', async ({ page, app }) => {
    await app.loadDemo()
    const accounts = await app.api.get('/accounts')
    expect(accounts.map((a) => a.account_label).sort()).toEqual(['Kotak savings', 'SBI savings'])
    for (const account of accounts) expect(account.balance, `${account.account_label} balance`).not.toBeNull()

    const moved = (await app.api.get('/transactions?category=Self%20Transfers&include=annotation&limit=1000'))
    expect(moved.length, 'payments paired as transfers').toBeGreaterThanOrEqual(6)
    expect(new Set(moved.map((t) => t.transfer?.text))).toEqual(new Set(['Moved to SBI savings', 'Moved from Kotak savings']))
    // Out leaves them out: the month's Out is the debits that are not transfers or investments.
    const month = '2026-10'
    const all = await app.api.get(`/transactions?month=${month}&include=annotation&limit=1000`)
    const spent = all.filter((t) => t.debit_credit === 'debit' && !['Self Transfers', 'Investments'].includes(t.category)).reduce((sum, t) => sum + t.amount, 0)
    expect((await app.api.get(`/insights?month=${month}`)).verdict.money_out).toBeCloseTo(spent, 2)

    await open(page, '/transactions')
    // The move is on the 28th, which today (the 15th) has not reached: look at every month.
    await page.getByRole('combobox', { name: 'Period' }).selectOption('all')
    await expect(page.getByRole('row').filter({ hasText: 'Moved to SBI savings' }).first()).toBeVisible()
    await open(page, '/statements')
    await expect(page.getByText('Kotak savings').first()).toBeVisible()
    await expect(page.getByText('SBI savings').first()).toBeVisible()
  })

  test('removing the demo data leaves what the user added', async ({ page, app }) => {
    await app.loadDemo()
    // Things the user made themselves, which removal must not touch.
    const person = await app.api.post('/people', { name: 'E2E Friend', upi: 'e2e.friend@upi', relationship: 'friend' })
    const rule = await app.api.post('/rules', { pattern: 'bookstore', category: 'Shopping', subcategory: 'General Retail' })
    await app.api.put('/config', { confidence_threshold: 0.7 })

    await openSettingsView(page, 'Your data')
    await page.getByRole('main').getByRole('button', { name: 'Remove sample data', exact: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Remove sample data', exact: true }).click()
    // The app returns to This month by itself once the data is gone.
    await expect(page.getByRole('button', { name: 'Try it with sample data' })).toBeVisible()

    expect(await app.api.get('/statements')).toEqual([])
    expect((await app.api.get('/people')).map((p) => p.id)).toEqual([person.id])
    expect((await app.api.get('/rules')).map((r) => r.id)).toEqual([rule.id])
    expect((await app.api.get('/config')).confidence_threshold).toBe(0.7)
  })

  // The search opens what it found, wherever that is: another month than the one on
  // screen, with the payment's panel open, and a person's results are their payments,
  // not a text search that can land on "No transactions".
  test('search opens the exact payment from another month', async ({ page, app }) => {
    await app.loadDemo()
    const [payment] = await app.api.get('/transactions?q=September%20rent')
    expect(payment, 'the demo payment noted "September rent"').toBeDefined()
    expect(payment.txn_date.slice(0, 7)).toBe('2026-09')

    await open(page, '/month')
    await page.keyboard.press('Control+K')
    await page.getByRole('combobox', { name: 'Search' }).fill('September rent')
    await page.getByRole('option', { name: /01 Sep/ }).click()

    const panel = await openDetails(page)
    await expect(panel.getByText('As printed on the statement')).toBeVisible()
    await expect(panel.getByText(payment.raw_description)).toBeVisible()
    // The period followed the payment, and its row is on the page behind the panel.
    await expect(page.getByRole('combobox', { name: 'Period' })).toHaveValue('2026-09')
    // The words of the row, not their order: a phone puts the date after the payee.
    await expect(
      page.getByRole('row', { name: /Amit Kumar/ }).filter({ hasText: '1 Sep' }).filter({ hasText: 'September rent' }),
    ).toBeVisible()
    await expect(page).not.toHaveURL(/txn=/)
  })

  test('search for a person lists their payments across every month', async ({ page, app }) => {
    await app.loadDemo()
    await open(page, '/month')
    await pressShellButton(page, 'Search')
    await page.getByRole('combobox', { name: 'Search' }).fill('neha')
    await page.getByRole('option', { name: /Neha Gupta/ }).filter({ hasText: 'person' }).click()

    await expect(page.getByRole('button', { name: /Person: Neha Gupta/ })).toBeVisible()
    await expect(page.getByRole('row').nth(1)).toBeVisible()
    await expect(page.getByText('No transactions')).toHaveCount(0)
    await expect(page.getByRole('combobox', { name: 'Period' })).toHaveValue('all')
  })

  test('a repeated payee is one result that filters to all of its payments', async ({ page, app }) => {
    await app.loadDemo()
    await open(page, '/month')
    await page.keyboard.press('Control+K')
    await page.getByRole('combobox', { name: 'Search' }).fill('swiggy')
    const payee = page.getByRole('option', { name: /Swiggy - all transactions/i })
    await expect(payee).toHaveCount(1)
    await payee.click()
    await expect(page.getByRole('button', { name: /Payee: Swiggy/i })).toBeVisible()
    await expect(page.getByRole('row').nth(1)).toBeVisible()
  })

  // One vocabulary: outside developer mode no screen speaks the machine room's
  // words. This reads what a person can see or hear on every screen, tooltips
  // and labels included, which the source guard cannot see for text the server sends.
  test('no screen speaks the machine room\'s words', async ({ page, app, tolerate }) => {
    await app.loadDemo()
    const { month } = await app.api.get('/insights')
    const spoken = () => page.evaluate(() => {
      const text = [document.body.innerText]
      for (const el of document.querySelectorAll('[title],[aria-label],[placeholder],[alt]')) {
        text.push(el.getAttribute('title'), el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('alt'))
      }
      return text.filter(Boolean).join('\n')
    })
    const seen = {}
    const check = async (where) => {
      await page.waitForLoadState('networkidle')
      const found = (await spoken()).split('\n').filter((line) => machineWords(line).length)
      if (found.length) seen[where] = found.slice(0, 3)
    }

    for (const route of ['/month', '/money-map', '/transactions', '/check', '/people', '/people/groups', '/statements', `/month/${month}/summary`]) {
      await open(page, route)
      await check(route)
    }
    // A payment open in its panel.
    await open(page, '/transactions')
    await page.getByRole('row').nth(1).locator('[data-txn-id]').click()
    await openDetails(page)
    await expect(page.getByText('As printed on the statement')).toBeVisible()
    await check('a payment panel')
    for (const tab of ['Categorising', 'Categories', 'Payees and rules', 'Assistant', 'Your data']) {
      await openSettingsView(page, tab)
      if (tab === 'Categorising') await page.getByRole('button', { name: 'Advanced' }).click()
      await check(`Settings > ${tab}`)
    }

    // A toast: turning developer mode on says so, then off again.
    await openSettingsView(page, 'Categorising')
    const developer = page.getByRole('switch', { name: 'Developer mode' })
    await developer.click()
    await expect(page.getByText('Developer mode on')).toBeVisible()
    // The page itself is in developer mode now, where the machine room's words belong.
    expect(machineWords(await page.getByText('Developer mode on').innerText()), 'words of the toast').toEqual([])
    await developer.click()
    await expect(page.getByText('Developer mode off')).toBeVisible()

    // The statement menu and a dialog it opens. A plain click: Playwright scrolls the button
    // into view as it clicks, and the scroll event that follows must not close the menu.
    await open(page, '/statements')
    await page.getByRole('button', { name: /^More for / }).first().click()
    await expect(page.getByRole('menu')).toBeVisible()
    await check('the statement menu')
    await page.getByRole('menuitem', { name: 'Start over' }).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    await check('a dialog')
    await page.getByRole('button', { name: 'Cancel' }).click()

    // An error state: the checklist of This month when its request fails.
    tolerate(/\/api\/months\/\d{4}-\d{2}$/, 503)
    await page.route(/\/api\/months\/\d{4}-\d{2}$/, (route) => route.fulfill({
      status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'down for the test' }),
    }))
    await open(page, '/month')
    await expect(page.getByRole('alert').filter({ hasText: "Couldn't load whether this month can be closed." })).toBeVisible()
    await check('an error state')

    expect(seen, 'lines that use a word from the machine room').toEqual({})
  })

  test('Settings opens Categorising from an old Insights link, and keeps the machine room behind Advanced', async ({ page }) => {
    await page.goto('/#/settings?tab=insights')
    await expect(page.getByRole('heading', { name: 'When to ask you' })).toBeVisible()
    await expect(page).toHaveURL(/#\/settings\/categorising$/)

    await openSettingsView(page, 'Categorising')
    // Plain status first, in the app's own words.
    await expect(page.getByRole('status').filter({ hasText: /Categorising uses/ })).toContainText(/through Ollama on your computer/)
    await expect(page.getByRole('heading', { name: 'Matching similar transactions' })).toHaveCount(0)
    const advanced = page.getByRole('button', { name: 'Advanced' })
    await expect(advanced).toHaveAttribute('aria-expanded', 'false')
    await advanced.click()
    await expect(page.getByRole('heading', { name: 'Matching similar transactions' })).toBeVisible()
  })

  test('Advanced says how many payments are ready to match, and Update now gets the rest ready', async ({ page, app }) => {
    await app.loadDemo()
    await openSettingsView(page, 'Categorising')
    await page.getByRole('button', { name: 'Advanced' }).click()
    const line = page.getByText(/\d+ of \d+ transactions? ready to match/)
    await expect(line).toBeVisible()
    await expect(page.getByRole('button', { name: /Forget/ })).toHaveCount(0)

    const { ready, total } = await app.api.get('/embeddings/coverage')
    const update = page.getByRole('button', { name: 'Update now' })
    if (ready === total) {
      await expect(update).toHaveCount(0)
      return
    }
    await expect(line).toContainText(`${ready} of ${total} transactions`)
    await update.click()
    await expect(line).toContainText(`${total} of ${total} transactions ready to match`)
    await expect(update).toHaveCount(0)
  })
})
