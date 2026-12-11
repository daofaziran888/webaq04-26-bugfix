import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { newPage } from './cdp-client.mjs'

const BASE = process.env.E2E_BASE ?? 'http://127.0.0.1:5173'
const results = []
const check = (name, cond, detail = '') => {
  results.push({ name, ok: !!cond, detail })
  console.log((cond ? 'PASS' : 'FAIL') + ' - ' + name + (detail ? ' :: ' + detail : ''))
}

const chrome = spawn('chromium', [
  '--headless=new',
  '--no-sandbox',
  '--disable-gpu',
  '--remote-debugging-port=' + (process.env.E2E_PORT ?? '9222'),
  '--user-data-dir=/tmp/chrome-e2e-profile',
  'about:blank',
], { stdio: 'ignore' })

const browserUrl = 'http://127.0.0.1:' + (process.env.E2E_PORT ?? '9222')
for (let i = 0; i < 40; i++) {
  try {
    await fetch(browserUrl + '/json/version')
    break
  } catch {
    await sleep(250)
  }
}

const client = await newPage(browserUrl)

// 生成在页面里执行的 JS（全部用字符串拼接，避免嵌套模板字符串）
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
  // 标签 A：先打开余量登记页（北坡）；标签 B：东谷。视口均为 390x844。
  const tabA = await client.createTab(BASE + '/margin', 390, 844)
  const tabB = await client.createTab(BASE + '/margin', 390, 844)

  for (const tab of [tabA, tabB]) {
    // 显式写空台账（直接 removeItem 会触发示例种子回填）
    await client.evalJs(tab.sessionId,
      "localStorage.setItem('fiber-patrol-desk:entries', JSON.stringify({margin:[],route:[]}))")
  }
  await client.send('Page.reload', {}, tabA.sessionId)
  await sleep(400)
  await client.send('Page.reload', {}, tabB.sessionId)
  await sleep(400)

  async function registerMargin(tab, values) {
    await client.evalJs(tab.sessionId, clickJs('open-create'))
    await sleep(150)
    await client.evalJs(tab.sessionId, setValueJs('create-区段编号', values['区段编号']))
    await client.evalJs(tab.sessionId, setValueJs('create-备缆长度', values['备缆长度']))
    await client.evalJs(tab.sessionId, setValueJs('create-盘留位置', values['盘留位置']))
    await client.evalJs(tab.sessionId, clickJs('submit-create'))
    await sleep(200)
    const findAndConfirm =
      'const rows = Array.from(document.querySelectorAll("[data-testid^=row-]"));' +
      'const matched = rows.filter(r => r.textContent.includes(' + JSON.stringify(values['区段编号']) + '));' +
      'const row = matched[matched.length - 1];' +
      'if (!row) { return "no-row"; }' +
      'const id = row.getAttribute("data-testid").replace("row-", "");' +
      'document.querySelector("[data-testid=action-" + id + "-记录余量]").click(); return id;'
    const clicked = await client.evalJs(tab.sessionId, findAndConfirm)
    await sleep(200)
    return clicked
  }

  const idA = await registerMargin(tabA, { 区段编号: 'SEG-BEIPO', 备缆长度: '60', 盘留位置: '北坡K3+200' })
  const idB = await registerMargin(tabB, { 区段编号: 'SEG-DONGGU', 备缆长度: '70', 盘留位置: '东谷K5+800' })
  check('两个标签分别确认成功（拿到行 id）', idA !== 'no-row' && idB !== 'no-row', '北坡=' + idA + ' 东谷=' + idB)

  const snapshot = await client.evalJs(tabA.sessionId,
    "JSON.parse(localStorage.getItem('fiber-patrol-desk:entries')).margin")
  check('实际登记仍为两笔', snapshot.length === 2, 'count=' + snapshot.length)
  const segs = snapshot.map(r => r['区段编号']).sort()
  check('北坡与东谷两笔都持久化', JSON.stringify(segs) === JSON.stringify(['SEG-BEIPO', 'SEG-DONGGU']), segs.join(','))
  check('两笔均已确认', snapshot.every(r => r.status === '已确认'))
  check('两笔均有确认回执', snapshot.every(r => String(r['确认回执'] ?? '').startsWith('MARG-RCP-')))

  // 标签 A（先打开、先保存的北坡）刷新后仍能看到北坡，未被东谷覆盖
  await client.send('Page.reload', {}, tabA.sessionId)
  await sleep(400)
  const aText = await client.evalJs(tabA.sessionId, 'document.body.innerText')
  check('北坡标签重开仍显示北坡60米（未被东谷覆盖）', aText.includes('SEG-BEIPO') && aText.includes('北坡K3+200'))

  // 新标签打开路径规划，并在路径变更页登记两个待办
  const tabPlan = await client.createTab(BASE + '/route-planning', 390, 844)
  const tabRoute = await client.createTab(BASE + '/route', 390, 844)
  await sleep(400)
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

  // 规划标签通过 storage 事件自动同步；刷新一次确保最新
  await client.send('Page.reload', {}, tabPlan.sessionId)
  await sleep(400)

  async function openTodo(tab, routeNo) {
    await client.evalJs(tab.sessionId, setValueJs('todo-input', routeNo))
    await client.evalJs(tab.sessionId, clickJs('todo-query'))
    await sleep(200)
  }
  const boardText = (tab) => client.evalJs(tab.sessionId,
    "document.querySelector('[data-testid=planning-board]').innerText")

  await openTodo(tabPlan, 'ROUT-BP-1')
  const bp = await boardText(tabPlan)
  check('路径规划北坡待办可领 60 米并显示盘留位置', bp.includes('60') && bp.includes('北坡K3+200'),
    bp.replace(/\n/g, ' | ').slice(0, 160))

  await openTodo(tabPlan, 'ROUT-DG-1')
  const dg = await boardText(tabPlan)
  check('路径规划东谷待办可领 70 米并显示盘留位置', dg.includes('70') && dg.includes('东谷K5+800'),
    dg.replace(/\n/g, ' | ').slice(0, 160))

  const boardTop = await client.evalJs(tabPlan.sessionId,
    "Math.round(document.querySelector('[data-testid=planning-board]').getBoundingClientRect().top + window.scrollY)")
  check('办理板在文档顶端下方 900px 以内', boardTop <= 900, 'top=' + boardTop + 'px')

  // 幂等领用：北坡领 20 米
  await openTodo(tabPlan, 'ROUT-BP-1')
  await client.evalJs(tabPlan.sessionId,
    "const inp = document.querySelector('[data-testid^=claim-input-]');" +
    "inp.value = '20'; inp.dispatchEvent(new Event('input', { bubbles: true }));" +
    "document.querySelector('[data-testid^=claim-button-]').click(); 'ok'")
  await sleep(300)
  const afterClaim = await client.evalJs(tabA.sessionId,
    "JSON.parse(localStorage.getItem('fiber-patrol-desk:entries')).margin" +
    ".find(r => r['区段编号']==='SEG-BEIPO')")
  check('北坡领用 20 米已落账', afterClaim['领用记录']?.length === 1 && afterClaim['领用记录'][0].length === 20)

  // 受理后重开同一待办，查到原领用、余额 40
  await client.send('Page.reload', {}, tabPlan.sessionId)
  await sleep(400)
  await openTodo(tabPlan, 'ROUT-BP-1')
  const reopen = await boardText(tabPlan)
  check('重开同一待办查到原领用 20 米（幂等）', reopen.includes('原领用已受理') && reopen.includes('20 米'))
  const availAfter = await client.evalJs(tabPlan.sessionId,
    "document.querySelector('[data-testid^=available-]').innerText")
  check('北坡余额为 40 米（未重复扣减）', availAfter.trim() === '40', 'available=' + availAfter)

  // 东谷 70 米仍可独立领取
  await openTodo(tabPlan, 'ROUT-DG-1')
  const dgStill = await boardText(tabPlan)
  check('东谷 70 米仍可独立领取', dgStill.includes('70') && !dgStill.includes('原领用已受理'))

  // 同盘留点两笔更正只保留一份有效
  await registerMargin(tabA, { 区段编号: 'SEG-BEIPO', 备缆长度: '45', 盘留位置: '北坡K3+200' })
  await sleep(200)
  const corrected = await client.evalJs(tabA.sessionId,
    "JSON.parse(localStorage.getItem('fiber-patrol-desk:entries')).margin")
  const active = corrected.filter(r => r.status === '已确认' && r['有效'] !== false && r['盘留位置'] === '北坡K3+200')
  check('同盘留点更正后仅一份有效结果', active.length === 1 && String(active[0]['备缆长度']) === '45', 'active=' + active.length + ' len=' + (active[0]?.['备缆长度']))

  await client.closeTab(tabA.sessionId)
  await client.closeTab(tabB.sessionId)
  await client.closeTab(tabPlan.sessionId)
  await client.closeTab(tabRoute.sessionId)
} finally {
  chrome.kill('SIGKILL')
}

const failed = results.filter(r => !r.ok)
console.log('\n' + (results.length - failed.length) + '/' + results.length + ' checks passed')
process.exit(failed.length ? 1 : 0)
