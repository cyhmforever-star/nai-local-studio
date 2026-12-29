// Optional offline browser regression. Run with an existing playwright-core
// installation and a local Chromium or Edge binary. Never opens the native app.
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const { chromium } = createRequire(import.meta.url)(process.env.NAI_PLAYWRIGHT_CORE || 'playwright-core')
const edge = process.argv.includes('--edge')
const dir = 'src-tauri/target/codex-checks'
mkdirSync(dir, { recursive: true })
const out = mkdtempSync(join(dir, edge ? 'retouch-edge-' : 'retouch-chromium-'))
const server = await createServer({
  logLevel: 'error', server: { host: '127.0.0.1', port: 4199, strictPort: true, hmr: false, watch: null },
})
let browser
try {
  await server.listen()
  browser = await chromium.launch({
    headless: true, ...(edge ? { channel: 'msedge' } : { executablePath: process.env.NAI_CHROMIUM }),
  })
  console.log(browser.version(), out)
  for (const [width, height] of [[920, 620], [1440, 920]]) {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', serviceWorkers: 'block' })
    const errors = []
    const origin = 'http://127.0.0.1:4199'
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === origin || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
      errors.push('Unexpected request to ' + url.origin)
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(5500)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 200)) })
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: typeof name === 'string' })
    const click = (name, scope) => button(name, scope).click()
    const dialog = page.locator('.rt-studio[open]')
    const screenshot = async name => {
      await page.evaluate(() => document.fonts.ready)
      await page.screenshot({ path: join(out, width + '-' + name + '.png'), animations: 'disabled' })
      const issues = await page.evaluate(() => {
        const nodes = document.querySelectorAll('body, dialog[open], .rt-stage, .rt-inspector, .rt-top, .rt-mask, .rt-submit, .rt-gallery-actions, .rt-options, .rt-row, .rt-studio button, .gallery-toolbar-actions, .center-stage header')
        return [...nodes].filter(node => node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 2)
          .map(node => [node.className || node.tagName, node.scrollWidth - node.clientWidth, node.innerText.slice(0, 20)])
      })
      console.log(width, name, issues)
      assert.deepEqual(issues, [])
      assert(await page.evaluate(() => [...document.querySelectorAll('dialog[open],.rt-submit,.rt-gallery-actions')]
        .filter(e => e.clientWidth).every(e => {
          const r = e.getBoundingClientRect()
          return r.top >= -1 && r.bottom <= innerHeight + 1 && r.left >= -1 && r.right <= innerWidth + 1
        })))
    }
    try {
      await page.goto(origin)
      await page.locator('#base-positive-prompt').fill('sunset, mountain lake, full moon, landscape, stars')
      await click('生成 / 加入队列')
      await click(/确认消耗/)
      await button('微调').waitFor()
      await page.locator('.stage-image').evaluate(img => img.decode())
      const initial = await page.locator('.stage-image').getAttribute('src')
      await screenshot('source')
      await click('微调')
      await screenshot('consent')
      await click('同意并分析这张图')
      const photo = dialog.locator('.rt-mask-photo')
      await photo.locator('.rt-mask-box').waitFor()
      await screenshot('assistant')
      await dialog.getByLabel('我的想法').fill('只把月亮调亮一点，保留山和水面')
      await click('发送给助手')
      await dialog.getByRole('group', { name: '第 2 轮方案' }).getByRole('button', { name: /局部提亮/ }).click()
      await click('微调工具', dialog)
      await click('聚焦重绘', dialog)
      await click('保护笔', dialog)
      const rect = await photo.boundingBox()
      await page.mouse.click(rect.x + rect.width * 0.66, rect.y + rect.height * 0.305)
      await dialog.getByLabel('聚焦查看范围').waitFor()
      const blend = width > 920
      if (blend) await dialog.getByLabel('自然融合').check()
      await screenshot('focus')
      const shownMask = await photo.locator('.rt-mask-overlay').evaluate(canvas => canvas.toDataURL())
      const tip = page.locator('#studio-button-help')
      const helpTarget = button('保护笔', dialog)
      await helpTarget.hover()
      await tip.waitFor()
      assert.match(await tip.innerText(), /保留|保护/)
      await page.keyboard.press('Escape')
      await tip.waitFor({ state: 'hidden' })
      assert(await dialog.isVisible(), 'Esc should dismiss help before the workbench')
      await click('全部工具', dialog)
      await screenshot('tools')
      await click('收起', dialog)
      await click('提交微调 / 加入队列', dialog)
      await button(/确认消耗/).waitFor()
      await screenshot('approval')
      await click(/确认消耗/)
      await click('查看结果', dialog)
      await dialog.locator('.rt-thumb').waitFor()
      await dialog.locator('.rt-raster img').last().evaluate(img => img.decode())
      await screenshot('history')
      assert.equal(await dialog.locator('.rt-thumb').count(), 1)
      await dialog.getByLabel('显示选区').check()
      const overlay = dialog.locator('.rt-raster .rt-mask-overlay')
      assert(await overlay.evaluate((canvas, shown) => canvas.toDataURL() === shown, shownMask),
        'the history mask does not match the approved mask')
      const pixels = await overlay.evaluate(async mask => {
        const images = [...document.querySelectorAll('.rt-raster img')]
        const { width, height } = mask
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const ctx = canvas.getContext('2d', { willReadFrequently: true })
        const frames = await Promise.all(images.map(async img => {
          await img.decode()
          if (img.naturalWidth !== width || img.naturalHeight !== height) throw Error('unexpected focus dimensions')
          ctx.clearRect(0, 0, width, height)
          ctx.drawImage(img, 0, 0)
          return new Uint32Array(ctx.getImageData(0, 0, width, height).data.buffer)
        }))
        const rgba = mask.getContext('2d').getImageData(0, 0, width, height).data
        const counts = { changed: 0, protected: 0, outside: 0, halo: 0, leaked: 0 }
        for (let i = 0; i < width * height; i++) {
          const alpha = rgba[4 * i + 3]
          const changed = frames[0][i] !== frames[1][i]
          if (alpha === 128) counts.changed += Number(changed)
          else if (alpha === 148) counts.halo += Number(changed)
          else {
            if (alpha === 157) counts.protected++
            else counts.outside++
            counts.leaked += Number(changed)
          }
        }
        return counts
      })
      console.log(width, 'focus pixels', pixels)
      assert(pixels.changed > 0 && pixels.protected > 0 && pixels.outside > 0)
      assert.equal(pixels.halo > 0, blend)
      assert.equal(pixels.leaked, 0)
      await dialog.getByLabel('显示选区').uncheck()
      await click('加入主图库', dialog)
      await dialog.locator('.rt-gallery-actions button:enabled').filter({ hasText: '移回微调历史' }).waitFor()
      await click('关闭微调工作台')
      await dialog.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('.stage-image').getAttribute('src'), initial, 'retouch took over the canvas')
      await click('图库')
      await page.locator('.gallery-card').nth(1).waitFor()
      assert.equal(await page.locator('.gallery-card').count(), 2)
      await screenshot('gallery')
      await click('微调历史')
      await click('移回微调历史', dialog)
      await dialog.locator('.rt-gallery-actions button:enabled').filter({ hasText: '加入主图库' }).waitFor()
      await click('关闭微调工作台')
      await page.locator('.gallery-card').nth(1).waitFor({ state: 'detached' })
      assert.equal(await page.locator('.gallery-card').count(), 1)
      await click('微调历史')
      await dialog.locator('.rt-thumb').waitFor()
      await click('加入主图库', dialog)
      await dialog.locator('.rt-gallery-actions button:enabled').filter({ hasText: '移回微调历史' }).waitFor()
      const confirm = page.getByRole('dialog', { name: '删除微调图像？' })
      await click('删除图像', dialog)
      await confirm.waitFor()
      assert.match(await confirm.innerText(), /1 张也会从主图库移除/)
      assert.equal(await button('取消', confirm).evaluate(el => el === document.activeElement), true)
      await screenshot('delete')
      await page.keyboard.press('Escape')
      await confirm.waitFor({ state: 'hidden' })
      assert.equal(await dialog.locator('.rt-thumb').count(), 1, 'cancel removed the version')
      await click('删除图像', dialog)
      await click('确认删除', confirm)
      await dialog.getByText('还没有微调结果', { exact: true }).waitFor()
      await click('关闭微调工作台')
      await page.locator('.gallery-card').nth(1).waitFor({ state: 'detached' })
      assert.equal(await page.locator('.gallery-card').count(), 1, 'the original must survive')
      await click('微调历史')
      await dialog.getByText('还没有微调结果', { exact: true }).waitFor()
      assert.deepEqual(errors, [])
    } catch (err) {
      await page.screenshot({ path: join(out, width + '-failure.png') })
      console.error(errors, (await page.locator('body').innerText()).slice(-680))
      throw err
    } finally { await context.close() }
  }
} finally { await browser?.close(); await server.close() }
