// 最小 Chrome DevTools Protocol 客户端：用 ws 连接 chromium --remote-debugging-port
import { WebSocket } from 'ws'

export async function newPage(browserUrl) {
  const ver = await (await fetch(`${browserUrl}/json/version`)).json()
  const wsUrl = ver.webSocketDebuggerUrl
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve) => ws.on('open', resolve))
  let id = 0
  const pending = new Map()
  const sessions = new Map()
  const eventWaiters = new Map()
  ws.on('message', (data) => {
    const msg = JSON.parse(data.toString())
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
      return
    }
    if (msg.method === 'Target.attachedToTarget') {
      sessions.set(msg.params.sessionId, msg.params.targetInfo.targetId)
    }
    const key = msg.sessionId ? `${msg.sessionId}:${msg.method}` : msg.method
    const queue = eventWaiters.get(key)
    if (queue && queue.length) queue.shift()(msg.params)
  })
  function send(method, params = {}, sessionId) {
    const mid = ++id
    return new Promise((resolve, reject) => {
      pending.set(mid, { resolve, reject })
      ws.send(JSON.stringify({ id: mid, method, params, sessionId }))
    })
  }
  function waitEvent(method, sessionId, timeout = 8000) {
    const key = sessionId ? `${sessionId}:${method}` : method
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting ${method}`)), timeout)
      const queue = eventWaiters.get(key) ?? []
      queue.push((params) => { clearTimeout(timer); resolve(params) })
      eventWaiters.set(key, queue)
    })
  }
  // 创建带独立尺寸的标签页（每个标签一个 session）
  async function createTab(url, width, height) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
    await send('Page.enable', {}, sessionId)
    await send('Runtime.enable', {}, sessionId)
    await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true }, sessionId)
    await send('Page.navigate', { url }, sessionId)
    await waitEvent('Page.loadEventFired', sessionId)
    return { sessionId, targetId }
  }
  async function evalJs(sessionId, expression) {
    // IIFE 包裹，避免多次 evaluate 的顶层 const/let 在全局词法环境里撞名。
    // 含语句（分号）的按函数体执行并取最后表达式，纯表达式直接 return。
    const isBlock = expression.includes(';')
    const wrapped = isBlock
      ? '(function(){ ' + expression + ' })()'
      : '(function(){ return (' + expression + '); })()'
    const res = await send('Runtime.evaluate', { expression: wrapped, awaitPromise: true, returnByValue: true }, sessionId)
    if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails.exception?.description ?? res.exceptionDetails))
    return res.result.value
  }
  async function closeTab(sessionId) {
    await send('Runtime.evaluate', { expression: 'window.close()' }, sessionId).catch(() => {})
  }
  return { createTab, evalJs, closeTab, send }
}
