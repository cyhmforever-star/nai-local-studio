// Offline regression for list anchoring and editing the active recipe.
// Run with an existing playwright-core installation. All data is page-local.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { createServer, preview } from 'vite'

const { chromium } = createRequire(import.meta.url)(process.env.NAI_PLAYWRIGHT_CORE || 'playwright-core')
const edge = process.argv.includes('--edge')
const production = process.argv.includes('--production')
const port = edge ? 4202 : 4201
const dir = 'src-tauri/target/codex-checks'
mkdirSync(dir, { recursive: true })
const out = mkdtempSync(join(dir, edge ? 'library-edge-' : 'library-chromium-'))
const local = { host: '127.0.0.1', port, strictPort: true }
const server = production
  ? await preview({ logLevel: 'error', preview: local })
  : await createServer({ logLevel: 'error', server: { ...local, hmr: false, watch: null } })
let browser
try {
  if (!production) await server.listen()
  browser = await chromium.launch(edge
    ? process.env.NAI_EDGE ? { executablePath: process.env.NAI_EDGE } : { channel: 'msedge' }
    : { executablePath: process.env.NAI_CHROMIUM })
  console.log(browser.version(), out)
  for (const [width, height] of [[920, 620], [1440, 920]]) {
    const context = await browser.newContext({ viewport: { width, height }, locale: 'zh-CN', serviceWorkers: 'block' })
    const errors = []
    const origin = 'http://127.0.0.1:' + port
    await context.route('**/*', route => {
      const url = new URL(route.request().url())
      if (url.origin === origin || ['blob:', 'data:'].includes(url.protocol)) return route.continue()
      errors.push('Unexpected request to ' + url.origin)
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(5000)
    page.on('pageerror', e => errors.push(e.message))
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 150)) })
    const button = (name, scope = page) => scope.getByRole('button', { name, exact: true })
    const field = name => page.getByLabel(name, { exact: true })
    const tab = name => page.getByRole('tab', { name, exact: true }).click()
    const row = name => page.locator('li.library-card').filter({ has: button('编辑词条 ' + name) })
    const editor = field('词条内容')
    const base = field('正向提示词 (Base Prompt)')
    const focus = el => el.evaluate(el => document.activeElement === el)
    const checkLayout = async () => {
      const selectors = ['.library-card', '.library-editor', '.library-prompt-field', '.library-preview',
        '.prompt-tag-list', '.active-recipe', '.active-recipe-items', '.active-item-edit',
        '.left-inspector', '.right-tab-content', 'dialog[open]']
      const overflows = await page.locator(selectors.join(',')).evaluateAll(els =>
        els.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1).map(el => el.className))
      assert.deepEqual(overflows, [], 'controls overflow the inspector horizontally')
    }
    const capture = step => page.screenshot({ path: join(out, width + '-' + step + '.png'), animations: 'disabled' })
    const anchor = async (label) => button(label).evaluate(el => {
      const box = el.closest('li').getBoundingClientRect()
      const scroller = el.closest('.left-inspector')
      const top = scroller.querySelector('.sub-tabs').getBoundingClientRect().bottom
      return { y: box.top, shown: box.top >= top - 1 && box.bottom <= scroller.getBoundingClientRect().bottom + 1,
        index: Array.from(scroller.querySelectorAll('.library-card')).indexOf(el.closest('li')) }
    })
    try {
      await page.goto(origin)
      await button('素材库').click()
      const names = ['林间薄雾', '山顶晨光', '云影', '柔焦', '青石小路', '远景', '晚霞', '松针', '湖光', '群星', '冰雪', '暖色', '蓝调', '池塘', '倒影', '落日', '斜阳', '水彩', '苔藓', '天光']
      const scene = ['haze, morning, mist', 'sunrise, mountain, warm light', 'sky, clouds, blue hour',
        'soft focus, bokeh, film grain', 'stone path, forest, moss', 'wide shot, panorama, depth of field',
        'sunset, pink sky, golden hour', 'pine tree, needles, branches', '', 'night sky, stars, milky way',
        'snow, winter, frost', 'warm colors, glow, backlight', 'cool colors, blue tint, night']
      for (const [index, name] of names.entries()) {
        if (!await field('词条名称').isVisible()) await button('添加词条').click()
        await field('词条名称').fill(name)
        await editor.fill(scene[index] || 'soft light, 1.25::blue sky, clouds::, lake, ||dawn|dusk||, pine forest, watercolor, mist')
        await button('新建词条').click()
        await button('编辑词条 ' + name).waitFor()
      }
      await button('编辑词条 湖光').evaluate(el => el.closest('li').scrollIntoView({ block: 'center' }))
      const before = await anchor('编辑词条 湖光')
      await capture('before')
      await button('编辑词条 湖光').click()
      await field('词条名称').fill('湖面月光')
      await button('编辑词条内容标签 1.25::blue sky, clouds::').click()
      assert.equal(await editor.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), '1.25::blue sky, clouds::')
      await button('移除词条内容标签 lake').click()
      assert.equal(await editor.inputValue(), 'soft light, 1.25::blue sky, clouds::, ||dawn|dusk||, pine forest, watercolor, mist')
      await capture('editing')
      await button('保存词条修改').click()
      await button('编辑词条 湖面月光').waitFor()
      await capture('saved')
      const after = await anchor('编辑词条 湖面月光')
      console.log(width, { before, after })
      assert.ok(after.shown, 'saved row must stay visible below sticky navigation')
      assert.equal(after.index, before.index)
      assert.ok(Math.abs(before.y - after.y) <= 2, 'the edited row moved')
      assert.ok(await focus(button('编辑词条 湖面月光')))
      await button('挂载至配方', row('湖面月光')).click()
      await button('挂载至配方', row('松针')).click()
      await tab('角色卡')
      await field('角色卡名称').fill('林间旅人')
      await field('角色卡正向词').fill('silver hair, brown coat, green eyes')
      await button('保存角色卡').click()
      await button('载入角色').click()
      await button('编辑当前角色 #1 林间旅人').click()
      assert.ok(await focus(field('角色 #1 正向提示词')))
      await button('移除#1 正向提示词标签 brown coat').click()
      assert.equal(await field('角色 #1 正向提示词').inputValue(), 'silver hair, green eyes')
      await tab('提示词组')
      await button('新建提示词组').click()
      const dialog = page.getByRole('dialog')
      await field('提示词组名称').fill('山林夜色')
      await field('提示词组正向词').fill('moonlight, forest, wide shot, stars, soft shadows, watercolor')
      await field('提示词组反向词').fill('blurry, noise, text')
      await checkLayout()
      await button('保存提示词组', dialog).click()
      await button('应用提示词组 山林夜色').click()
      await button('编辑当前提示词组 山林夜色').click()
      assert.ok(await focus(base))
      // Exercise the local recipe snapshot on a generated test scene only.
      await page.getByText(/浏览器预览.*当前页面/).waitFor()
      await button('生成 / 加入队列').click()
      await page.getByRole('button', { name: /确认消耗/ }).click()
      await button('微调').waitFor()
      await page.locator('.stage-image').evaluate(img => img.decode())
      await page.getByRole('tab', { name: /提示词与多角色/ }).click()
      await button('参数与参考').click()
      await button('编辑挂载词条 湖面月光').click()
      assert.ok(await focus(field('词条名称')))
      assert.equal(await field('词条名称').inputValue(), '湖面月光')
      await page.locator('#studio-prompts-panel').evaluate(el => { el.scrollTop = 0 })
      await field('词条名称').fill('湖光与云影')
      if (width > 920) {
        await row('松针').evaluate(el => {
          const sidebar = el.closest('.left-inspector')
          const tabs = sidebar.querySelector('.sub-tabs')
          sidebar.scrollTop += el.getBoundingClientRect().top - tabs.getBoundingClientRect().bottom - 10
        })
      }
      await checkLayout()
      await page.mouse.move(width / 2, 60)
      await page.locator('.library-notice').waitFor({ state: 'hidden' })
      await capture('active')
      await field('词条名称').fill('松针')
      await editor.press('Control+Enter')
      await row('湖面月光').getByRole('alert').waitFor()
      assert.match(await row('湖面月光').getByRole('alert').innerText(), /同名/)
      await field('词条名称').fill('湖光与云影')
      await editor.press('Meta+Enter')
      await button('编辑挂载词条 湖光与云影').waitFor()
      assert.ok((await anchor('编辑词条 湖光与云影')).shown)
      await checkLayout()
      await capture('active-saved')
      await button('卸载词条 #1 湖光与云影').click()
      assert.equal(await row('湖光与云影').count(), 1)
      await button('从配方移除角色 #1').click()
      await button('移除当前提示词组 山林夜色').click()
      await button('取消', dialog).click()
      assert.match(await base.inputValue(), /moonlight/)
      await button('移除当前提示词组 山林夜色').click()
      await button('清空两栏', dialog).click()
      assert.equal(await base.inputValue(), '')
      await field('搜索素材').fill('湖光与云影')
      await button('编辑词条 湖光与云影').click()
      await field('词条名称').fill('冬日雨雾')
      await button('保存词条修改').click()
      await button('编辑词条 冬日雨雾').waitFor()
      assert.equal(await field('搜索素材').inputValue(), '湖光与云影')
      assert.ok((await anchor('编辑词条 冬日雨雾')).shown)
      await field('搜索素材').fill('松针')
      assert.equal(await row('冬日雨雾').count(), 0)
      await button('编辑词条 松针').click()
      for (const [input, label] of [[editor, '词条内容'], [base, '正向提示词']]) {
        const words = Array.from({ length: 101 }, (_, i) => 'long prompt ' + i)
        await input.fill(words.join(', '))
        await button('展开' + label + '其余 98 个标签').click()
        await button('展开' + label + '其余 50 个标签').click()
        await button('展开' + label + '其余 2 个标签').click()
        await input.evaluate(el => { el.scrollTop = 0 })
        await button('编辑' + label + '标签 long prompt 100').click()
        await page.waitForFunction(el => el.scrollHeight - el.clientHeight - el.scrollTop < 28, await input.elementHandle())
        assert.equal(await input.evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), words.at(-1))
        await button('编辑' + label + '标签 long prompt 50').click()
        const middle = await input.evaluate(el => el.scrollTop / (el.scrollHeight - el.clientHeight))
        assert.ok(middle > .35 && middle < .65, 'middle tag should be visible inside its textarea')
        await checkLayout()
      }
      console.log(width, 'active recipe, keyboard save, conflict retry, filtered rename and 101-tag selection passed')
      assert.deepEqual(errors, [])
    } catch (error) {
      await capture('failure')
      console.error(errors)
      throw error
    } finally { await context.close() }
  }
} finally { await browser?.close(); await server.close() }
