// 复测场景：规划标签已打开北坡待办；余量确认后关闭登记页，回原待办领用；
// 领用受理、结果未显示就关页，按同一待办号重开须查到原领用、不再扣一次；东谷独立可领。
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { newPage } from './cdp-client.mjs'

const BASE = process.env.E2E_BASE ?? 'http://127.0.0.1:5173'
const PORT = process.env.E2E_PORT ?? '9224'
const results = []
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail })
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? ' :: ' + detail : ''))
}

const chrome = spawn('chromium', [
  '--headless=new', '--no-sandbox', '--disable-gpu',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=/tmp/chrome-e2e-profile-2',
  'about:blank',
], { stdio: 'ignore' })
const browserUrl = 'http://127.0.0.1:' + PORT
for (let i = 0; i < 40; i++) {
  try { await fetch(browserUrl + '/json/version'); break } catch { await sleep(250) }
}
const client = await newPage(browserUrl)

function setValueJs(testid, value) {
  return (
    'const el = document.querySelector(' + JSON.stringify('[data-testid="' + testid + '"]') + ');' +
    'el.value = ' + JSON.stringify(value) + ';' +
    "el.dispatchEvent(new Event('input', { bubbles: true })); 'ok'"
  )
}
function clickJs(testid) {
  return 'document.querySelector(' + JSON.stringify('[data-testid="' + testid + '"]') + ').click(); "ok"'
}

try {
  // 先在路径变更页建好两个待办
  const tabRoute = await client.createTab(BASE + '/route', 390, 844)
  await client.evalJs(tabRoute.sessionId,
    "localStorage.setItem('fiber-patrol-desk:entries', JSON.stringify({margin:[],route:[]}))")
  await client.send('Page.reload', {}, tabRoute.sessionId)
  await sleep(300)
  async function registerRoute(values) {
    await client.evalJs(tabRoute.sessionId, clickJs('open-create'))
    await sleep(150)
    for (const [k, v] of Object.entries(values)) {
      await client.evalJs(tabRoute.sessionId, setValueJs('create-' + k, v))
    }
    await client.evalJs(tabRoute.sessionId, clickJs('submit-create'))
    await sleep(200)
  }
  await registerRoute({ 原路径: '北坡旧线', 新路径: '北坡新线', 变更原因: '规划改造', 区段编号: 'SEG-BEIPO', 登记编号: 'ROUT-BP-1' })
  await registerRoute({ 原路径: '东谷旧线', 新路径: '东谷新线', 变更原因: '规划改造', 区段编号: 'SEG-DONGGU', 登记编号: 'ROUT-DG-1' })

  // 规划标签提前打开，并已进入北坡待办（此时还没有余量）
  const tabPlan = await client.createTab(BASE + '/route-planning', 390, 844)
  await sleep(300)
  await client.evalJs(tabPlan.sessionId, setValueJs('todo-input', 'ROUT-BP-1'))
  await client.evalJs(tabPlan.sessionId, clickJs('todo-query'))
  await sleep(200)
  const emptyBoard = await client.evalJs(tabPlan.sessionId,
    "document.querySelector('[data-testid=planning-board]').innerText")
  check('待办先打开时暂无可用余量', emptyBoard.includes('暂无可领用的有效余量'))

  // 另一标签打开余量登记页，确认北坡 60 米后立即关闭登记页
  const tabMargin = await client.createTab(BASE + '/margin', 390, 844)
  await sleep(300)
  await client.evalJs(tabMargin.sessionId, clickJs('open-create'))
  await sleep(150)
  await client.evalJs(tabMargin.sessionId, setValueJs('create-区段编号', 'SEG-BEIPO'))
  await client.evalJs(tabMargin.sessionId, setValueJs('create-备缆长度', '60'))
  await client.evalJs(tabMargin.sessionId, setValueJs('create-盘留位置', '北坡K3+200'))
  await client.evalJs(tabMargin.sessionId, clickJs('submit-create'))
  await sleep(200)
  await client.evalJs(tabMargin.sessionId,
    'const btn = Array.from(document.querySelectorAll("[data-testid^=action-]")).filter(b => b.textContent.includes("记录余量")).pop(); btn.click(); "ok"')
  await sleep(300)
  // 立即关闭登记页
  await client.closeTab(tabMargin.sessionId)

  // 回到原待办（未刷新页面，靠 storage 事件自动同步），应能领用 60 米并核对盘留位置
  await sleep(400)
  const synced = await client.evalJs(tabPlan.sessionId,
    "document.querySelector('[data-testid=planning-board]').innerText")
  check('关闭登记页后原待办自动出现北坡60米与盘留位置',
    synced.includes('60') && synced.includes('北坡K3+200'), synced.replace(/\n/g, ' | ').slice(0, 140))

  // 受理领用，但在结果显示前就关闭规划页
  await client.evalJs(tabPlan.sessionId,
    "const inp = document.querySelector('[data-testid^=claim-input-]');" +
    "inp.value = '60'; inp.dispatchEvent(new Event('input', { bubbles: true }));" +
    "document.querySelector('[data-testid^=claim-button-]').click(); 'ok'")
  await sleep(150) // 不等待回执渲染，直接关页
  await client.closeTab(tabPlan.sessionId)

  // 按同一待办号重新打开
  const tabReopen = await client.createTab(BASE + '/route-planning', 390, 844)
  await sleep(300)
  await client.evalJs(tabReopen.sessionId, setValueJs('todo-input', 'ROUT-BP-1'))
  await client.evalJs(tabReopen.sessionId, clickJs('todo-query'))
  await sleep(200)
  const reopenText = await client.evalJs(tabReopen.sessionId,
    "document.querySelector('[data-testid=planning-board]').innerText")
  check('重开同一待办查到原领用 60 米', reopenText.includes('原领用已受理') && reopenText.includes('60 米'))
  const avail = await client.evalJs(tabReopen.sessionId,
    "document.querySelector('[data-testid^=available-]') ? document.querySelector('[data-testid^=available-]').innerText : 'no-row'")
  // 全部领完后该盘留点不再出现在可领用列表（no-row），或可领为 0；原领用卡片仍在
  check('北坡已无剩余可领（未重复扣减）', avail.trim() === '0' || avail === 'no-row', 'available=' + avail)

  // 再领一次应被幂等拦截，仍只有一笔领用记录
  const stored = await client.evalJs(tabReopen.sessionId,
    "JSON.parse(localStorage.getItem('fiber-patrol-desk:entries')).margin" +
    ".find(r => r['区段编号']==='SEG-BEIPO')")
  check('北坡只落了一笔领用记录', (stored['领用记录'] ?? []).length === 1)

  // 东谷 70 米独立登记后仍可独立领取
  const tabMargin2 = await client.createTab(BASE + '/margin', 390, 844)
  await sleep(300)
  await client.evalJs(tabMargin2.sessionId, clickJs('open-create'))
  await sleep(150)
  await client.evalJs(tabMargin2.sessionId, setValueJs('create-区段编号', 'SEG-DONGGU'))
  await client.evalJs(tabMargin2.sessionId, setValueJs('create-备缆长度', '70'))
  await client.evalJs(tabMargin2.sessionId, setValueJs('create-盘留位置', '东谷K5+800'))
  await client.evalJs(tabMargin2.sessionId, clickJs('submit-create'))
  await sleep(200)
  await client.evalJs(tabMargin2.sessionId,
    'const btn = Array.from(document.querySelectorAll("[data-testid^=action-]")).filter(b => b.textContent.includes("记录余量")).pop(); btn.click(); "ok"')
  await sleep(300)
  await client.closeTab(tabMargin2.sessionId)
  await client.evalJs(tabReopen.sessionId, setValueJs('todo-input', 'ROUT-DG-1'))
  await client.evalJs(tabReopen.sessionId, clickJs('todo-query'))
  await sleep(300)
  const dgText = await client.evalJs(tabReopen.sessionId,
    "document.querySelector('[data-testid=planning-board]').innerText")
  check('东谷70米仍可独立领取且显示盘留位置',
    dgText.includes('70') && dgText.includes('东谷K5+800') && !dgText.includes('原领用已受理'))

  await client.closeTab(tabRoute.sessionId)
  await client.closeTab(tabReopen.sessionId)
} finally {
  chrome.kill('SIGKILL')
}
const failed = results.filter(r => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed')
process.exit(failed.length ? 1 : 0)
