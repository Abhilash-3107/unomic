// J5 - No model connected. With both providers off, rows the rules cannot
// sort must still reach the user, and no screen may say "all done" while rows
// are unsorted or before anything has been uploaded.
import { test, expect } from '../fixtures.js'
import { open, openSettingsView } from '../lib/ui.js'
import { sortedByServer, uploadFixture } from '../lib/statement.js'

test.use({ modelMode: 'none' })

async function openTeachMe(page) {
  await open(page, '/check')
  await expect(page.getByText('Getting your transactions')).toBeHidden()
}

test.describe('J5 no model connected', () => {
  test("a fresh install's Check does not say all done before anything is uploaded", async ({ page }) => {
    await openTeachMe(page)
    await expect(page.getByText(/all done|all caught up/i)).toHaveCount(0)
  })

  test('Settings says plainly that sorting uses your rules and remembered payees only', async ({ page }) => {
    await openSettingsView(page, 'Categorising')
    await expect(page.getByRole('status').filter({ hasText: /^Only your rules/ })).toContainText('rules and remembered payees')
  })

  test('Ask Solon opens, says that no model is connected, and leads to adding one', async ({ page, app }) => {
    await app.loadDemo()
    await open(page, '/month/2026-10')
    const button = page.getByRole('button', { name: 'Ask Solon', exact: true })
    const wide = await button.isVisible()
    await (wide ? button : page.getByRole('link', { name: 'Ask Solon', exact: true })).click()
    await expect(page.getByText("No AI model is connected, so Solon can't answer yet.")).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Your message' })).toHaveCount(0)
    const add = page.getByRole('link', { name: 'Add a model', exact: true })
    if (wide) {
      await expect(add).toBeFocused()
      await page.keyboard.press('Enter')
    } else {
      await add.click()
    }
    await expect(page).toHaveURL(/#\/settings\/categorising$/)

    // A model chosen here is heard of beside the page at once.
    if (wide) {
      await page.getByRole('radio', { name: /^On this computer/ }).check()
      await page.getByRole('button', { name: 'Save', exact: true }).click()
      await expect(page.getByRole('textbox', { name: 'Your message' })).toBeVisible()
    }
  })

  test('the server takes no question without a model', async ({ app }) => {
    const { id } = await app.api.post('/chat/conversations', { mode: 'ask' })
    const refused = await fetch(`${app.url}/api/chat/conversations/${id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: 'Hello' }),
    })
    expect(refused.status).toBe(409)
    expect((await refused.json()).detail).toBe("No AI model is connected, so Solon can't answer yet.")
  })

  test('Update now is disabled, with the reason, when matching is off', async ({ page, app }) => {
    await app.loadDemo()
    const { unavailable, ready, total } = await app.api.get('/embeddings/coverage')
    expect(unavailable).toContain('turned off')
    expect(ready, 'transactions ready to match with matching off').toBeLessThan(total)
    await openSettingsView(page, 'Categorising')
    await page.getByRole('button', { name: 'Advanced' }).click()
    const update = page.getByRole('button', { name: 'Update now' })
    await expect(update).toBeDisabled()
    await expect(page.getByText(/Matching similar transactions is turned off/)).toBeVisible()
    // And the server agrees: it refuses with that reason instead of failing.
    const refused = await fetch(`${app.url}/api/embeddings/generate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(refused.status).toBe(409)
  })

  test.describe('after a statement is sorted without a model', () => {
    let unsorted
    test.beforeEach(async ({ app }) => {
      const statement = await uploadFixture(app.api)
      const result = await sortedByServer(app.api, statement.id)
      expect(result.ai_active, 'the model must be off for this journey').toBe(false)
      unsorted = await app.api.get('/transactions?unannotated=true')
      expect(unsorted.length, 'rows the rules could not sort').toBeGreaterThan(0)
    })

    test('rows that got no category appear in Check', async ({ page }) => {
      await openTeachMe(page)
      const progress = page.getByRole('progressbar', { name: 'Check progress' })
      await expect(progress, 'Check should show a queue').toBeVisible({ timeout: 3000 })
      const total = Number(await progress.getAttribute('aria-valuemax'))
      expect(total).toBeGreaterThanOrEqual(unsorted.length)
    })

    test('Check does not say all done while rows are unsorted', async ({ page }) => {
      await openTeachMe(page)
      await expect(page.getByText(/all done|all caught up/i)).toHaveCount(0)
    })
  })
})

test.describe('J5 no AI chosen on the first run', () => {
  test.use({ firstRun: true })

  test('the rules still categorise, matching is off too, and the Add page says so', async ({ page, app }) => {
    await open(page, '/welcome')
    await page.getByRole('button', { name: 'Skip' }).click()
    await page.getByRole('radio', { name: /^No AI model/ }).click()
    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/#\/add$/)
    await expect(page.getByText('No AI model is used, only rules and remembered payees.')).toBeVisible()
    expect(await app.api.get('/config/llm')).toMatchObject({ llm_provider: 'none', embedding_provider: 'none' })

    const statement = await uploadFixture(app.api)
    const result = await sortedByServer(app.api, statement.id)
    expect(result.ai_active).toBe(false)
    expect(result.rule_matched, 'rows the built-in rules sorted').toBeGreaterThan(0)
  })
})
