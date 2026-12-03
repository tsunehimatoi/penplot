import { expect, test } from '@playwright/test'
import { Api } from '../helpers/api'
import { uniq } from '../helpers/env'
import { plotGcode } from '../helpers/gcode'

test.use({ storageState: { cookies: [], origins: [] } })

test('batch focus advances through three sheets when continuing', async ({ page }) => {
  const machine = await Api.anonymous()
  try {
    await machine.resetMachine()
    const batch = uniq('three-sheets')
    const file = await machine.importGcode(`${batch}.gcode`, plotGcode(60))
    for (const seq of [1, 2, 3]) {
      await machine.post('/jobs', { source: { file_id: file }, name: `${batch}-${seq}`, batch_id: batch, seq })
    }
    await page.goto('/welcome')
    await page.getByRole('button', { name: '以后再说' }).click()
    await expect(page).toHaveURL(/\/studio/)
    await page.goto('/jobs')
    const selected = page.getByRole('option', { selected: true })
    await expect(selected).toContainText(`${batch}-1`)
    await page.getByRole('button', { name: '开始打印', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: '开始', exact: true }).click()
    for (const seq of [2, 3]) {
      const next = page.getByRole('button', { name: '已换纸，继续下一页' })
      await expect(next).toBeVisible()
      await expect(selected).toContainText(`${batch}-${seq}`)
      await next.click()
    }
    await expect(selected).toContainText('已完成')
    await expect(selected).toContainText(`${batch}-3`)
  } finally {
    await machine.dispose()
  }
})
