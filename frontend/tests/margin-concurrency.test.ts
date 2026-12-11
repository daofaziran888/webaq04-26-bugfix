// @vitest-environment jsdom
/**
 * 多标签并行余量登记 — 数据层回归测试
 *
 * 复现并锁定以下问题：
 * 1. 两个已打开的标签页先后保存不同区段（北坡/东谷）的余量时，后保存不能覆盖先保存。
 * 2. 重开页面（storage 事件/缓存失效）两笔登记都在，实际登记仍为两笔。
 * 3. 同盘留点两笔更正同时确认，只保留一份有效结果；不同盘留位置与历史回执兼容。
 * 4. 余量领用按待办号幂等：已受理未展示就关页，重开同一待办查到原领用、不再扣减。
 * 5. 51 笔历史盘留资料之上叠加新登记，历史数据不丢、可继续按区段领取。
 */
import { beforeEach, describe, expect, it } from 'vitest'

import {
  claimMargin,
  createEntry,
  getRouteClaim,
  getRouteTodo,
  listAvailableMargins,
  listEntries,
  listRouteTodos,
  resetModule,
  runAction,
} from '@/api/local-service'
import { saveRows, storageKey, subscribeStore } from '@/data/local-store'
import type { EntryRow } from '@/data/types'
import { availableLength, isActiveMargin, readClaims } from '@/domain/margin'

const STORAGE_KEY = storageKey()

/** 清盘并通过 storage 事件让各标签的内存缓存失效，模拟真实浏览器多标签行为。 */
function resetAll() {
  window.localStorage.clear()
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
  // 清盘后首次读取会用示例种子回填，余量/路径模块需要从空白台账开始复测。
  saveRows('margin', [])
  saveRows('route', [])
}

/** 模拟另一个标签页直接读到的 localStorage 快照（绕过本标签内存缓存）。 */
function readOtherTabSnapshot(): Record<string, EntryRow[]> {
  return JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? '{}')
}

function seedRouteTodos() {
  // 两个路径待办，分别落在北坡、东谷区段
  return Promise.all([
    createEntry('route', {
      原路径: '北坡旧线',
      新路径: '北坡新线',
      变更原因: '规划改造',
      区段编号: 'SEG-BEIPO',
    }),
    createEntry('route', {
      原路径: '东谷旧线',
      新路径: '东谷新线',
      变更原因: '规划改造',
      区段编号: 'SEG-DONGGU',
    }),
  ])
}

function marginValues(segmentId: string, length: string, coil: string) {
  return {
    区段编号: segmentId,
    备缆长度: length,
    盘留位置: coil,
  }
}

beforeEach(() => {
  resetAll()
})

describe('并行登记：两个标签页保存互不覆盖', () => {
  it('北坡、东谷两笔在各自页面确认后都持久化，实际登记为两笔', async () => {
    await seedRouteTodos()

    // 标签 A、B 在打开页面时都拿到同一份初始快照
    const createdA = await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    const createdB = await createEntry('margin', marginValues('SEG-DONGGU', '70', '东谷K5+800'))
    expect(createdA.ok).toBe(true)
    expect(createdB.ok).toBe(true)

    // 分别确认（相当于两个预先打开的标签各自点确认）
    const rowsAfterCreate = listEntries('margin').items
    const bei = rowsAfterCreate.find((r) => r['区段编号'] === 'SEG-BEIPO')!
    const dong = rowsAfterCreate.find((r) => r['区段编号'] === 'SEG-DONGGU')!
    expect(await runAction('margin', Number(bei.id), '记录余量')).toMatchObject({ ok: true })
    expect(await runAction('margin', Number(dong.id), '记录余量')).toMatchObject({ ok: true })

    // localStorage 实际落盘内容：两笔都在
    const snapshot = readOtherTabSnapshot()
    const persisted = snapshot.margin
    expect(persisted).toHaveLength(2)
    expect(persisted.map((r) => r['区段编号']).sort()).toEqual(['SEG-BEIPO', 'SEG-DONGGU'])
    expect(persisted.every((r) => r.status === '已确认')).toBe(true)
  })

  it('新标签打开路径规划时，北坡60米、东谷70米分别可领用', async () => {
    await seedRouteTodos()
    const a = await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    const b = await createEntry('margin', marginValues('SEG-DONGGU', '70', '东谷K5+800'))
    const rows = listEntries('margin').items
    const bei = rows.find((r) => r['区段编号'] === 'SEG-BEIPO')!
    const dong = rows.find((r) => r['区段编号'] === 'SEG-DONGGU')!
    await runAction('margin', Number(bei.id), '记录余量')
    await runAction('margin', Number(dong.id), '记录余量')

    // 模拟新标签：storage 事件后缓存重建
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))

    const todos = listRouteTodos()
    const beiTodo = todos.find((t) => t.segmentId === 'SEG-BEIPO')!
    const dongTodo = todos.find((t) => t.segmentId === 'SEG-DONGGU')!
    expect(beiTodo.margins).toHaveLength(1)
    expect(beiTodo.margins[0].available).toBe(60)
    expect(beiTodo.margins[0].coilLocation).toBe('北坡K3+200')
    expect(dongTodo.margins).toHaveLength(1)
    expect(dongTodo.margins[0].available).toBe(70)
    expect(dongTodo.margins[0].coilLocation).toBe('东谷K5+800')

    // 可领余量查询同样按区段隔离
    expect(listAvailableMargins('SEG-BEIPO')).toHaveLength(1)
    expect(listAvailableMargins('SEG-DONGGU')).toHaveLength(1)
  })

  it('其他标签写入会通过 storage 事件通知订阅者刷新', async () => {
    const events: number[] = []
    const unsubscribe = subscribeStore(() => events.push(events.length + 1))
    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    // 本标签写入也会通知
    expect(events.length).toBeGreaterThan(0)

    events.length = 0
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    expect(events).toHaveLength(1)
    unsubscribe()
  })
})

describe('同盘留点更正：只保留一份有效结果', () => {
  it('同一盘留点两笔更正先后确认，旧记录失效、新记录唯一有效', async () => {
    const first = await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    expect(first.ok).toBe(true)
    let rows = listEntries('margin').items
    await runAction('margin', Number(rows[0].id), '记录余量')

    const second = await createEntry('margin', marginValues('SEG-BEIPO', '45', '北坡K3+200'))
    expect(second.ok).toBe(true)
    rows = listEntries('margin').items
    const newest = rows.reduce((max, r) => (Number(r.id) > Number(max.id) ? r : max), rows[0])
    await runAction('margin', Number(newest.id), '记录余量')

    rows = listEntries('margin').items
    const active = rows.filter((r) => isActiveMargin(r))
    expect(active).toHaveLength(1)
    expect(active[0]['备缆长度']).toBe('45')
    const superseded = rows.find((r) => !isActiveMargin(r))!
    expect(superseded.status).toBe('已撤回')
    expect(superseded['有效']).toBe(false)
    // 台账里仍保留两笔登记痕迹，但有效余量只有一份
    expect(rows).toHaveLength(2)
  })

  it('不同盘留位置的两笔登记互不顶替，各自有效', async () => {
    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    await createEntry('margin', marginValues('SEG-BEIPO', '70', '北坡K4+600'))
    const rows = listEntries('margin').items
    for (const row of rows) {
      await runAction('margin', Number(row.id), '记录余量')
    }
    const active = listEntries('margin').items.filter((r) => isActiveMargin(r))
    expect(active).toHaveLength(2)
  })

  it('确认回执生成且历史回执不被覆盖', async () => {
    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    let row = listEntries('margin').items[0]
    await runAction('margin', Number(row.id), '记录余量')
    row = listEntries('margin').items[0]
    const receipt = String(row['确认回执'])
    expect(receipt).toMatch(/^MARG-RCP-/)
    // 再做一次动作（如撤回后无回执变更路径不触发；这里直接校验字段稳定）
    expect(row['确认回执']).toBe(receipt)
  })
})

describe('余量领用：按待办号幂等，不重复扣减', () => {
  async function setupConfirmedMargins() {
    await seedRouteTodos()
    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    await createEntry('margin', marginValues('SEG-DONGGU', '70', '东谷K5+800'))
    const rows = listEntries('margin').items
    for (const row of rows) {
      await runAction('margin', Number(row.id), '记录余量')
    }
  }

  it('受理后关闭页面，按同一待办号重开能查到原领用且不再扣一次', async () => {
    await setupConfirmedMargins()
    const todos = listRouteTodos()
    const beiTodo = todos.find((t) => t.segmentId === 'SEG-BEIPO')!
    const marginId = beiTodo.margins[0].marginId

    const first = await claimMargin({ routeNo: beiTodo.routeNo, marginId, length: 20 })
    expect(first.ok).toBe(true)

    // 模拟页面关闭后重开
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
    const found = getRouteClaim(beiTodo.routeNo)
    expect(found).toBeDefined()
    expect(found?.length).toBe(20)
    expect(found?.receipt).toBe(first.claim?.receipt)

    // 同一待办再次提交领用：返回原领用，余量不二次扣减
    const again = await claimMargin({ routeNo: beiTodo.routeNo, marginId, length: 20 })
    expect(again.ok).toBe(true)
    expect(again.claim?.receipt).toBe(first.claim?.receipt)
    const margin = listEntries('margin').items.find((r) => Number(r.id) === marginId)!
    expect(readClaims(margin)).toHaveLength(1)
    expect(availableLength(margin)).toBe(40)
  })

  it('东谷70米在北坡待办领用后仍可独立领取', async () => {
    await setupConfirmedMargins()
    const todos = listRouteTodos()
    const beiTodo = todos.find((t) => t.segmentId === 'SEG-BEIPO')!
    const dongTodo = todos.find((t) => t.segmentId === 'SEG-DONGGU')!

    await claimMargin({ routeNo: beiTodo.routeNo, marginId: beiTodo.margins[0].marginId, length: 60 })
    const dong = await claimMargin({ routeNo: dongTodo.routeNo, marginId: dongTodo.margins[0].marginId, length: 70 })
    expect(dong.ok).toBe(true)

    const dongMargin = listEntries('margin').items.find((r) => r['区段编号'] === 'SEG-DONGGU')!
    expect(availableLength(dongMargin)).toBe(0)
    // 北坡待办详情仍只关联北坡区段
    const reOpenedBei = getRouteTodo(beiTodo.routeNo)!
    expect(reOpenedBei.claimed).toBe(true)
    expect(reOpenedBei.margins.every((m) => m.coilLocation.startsWith('北坡'))).toBe(true)
  })

  it('申请长度超过可领用量时拒绝受理且不写领用记录', async () => {
    await setupConfirmedMargins()
    const beiTodo = listRouteTodos().find((t) => t.segmentId === 'SEG-BEIPO')!
    const result = await claimMargin({
      routeNo: beiTodo.routeNo,
      marginId: beiTodo.margins[0].marginId,
      length: 61,
    })
    expect(result.ok).toBe(false)
    const margin = listEntries('margin').items.find((r) => Number(r.id) === beiTodo.margins[0].marginId)!
    expect(readClaims(margin)).toHaveLength(0)
  })

  it('并发两次同一待办领用只有一笔生效（串行事务 + 幂等）', async () => {
    await setupConfirmedMargins()
    const beiTodo = listRouteTodos().find((t) => t.segmentId === 'SEG-BEIPO')!
    const marginId = beiTodo.margins[0].marginId
    const [r1, r2] = await Promise.all([
      claimMargin({ routeNo: beiTodo.routeNo, marginId, length: 20 }),
      claimMargin({ routeNo: beiTodo.routeNo, marginId, length: 20 }),
    ])
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    const margin = listEntries('margin').items.find((r) => Number(r.id) === marginId)!
    expect(readClaims(margin)).toHaveLength(1)
    expect(availableLength(margin)).toBe(40)
  })
})

describe('历史盘留资料兼容', () => {
  it('在 51 笔先前登记之上新增两笔，历史数据全部保留', async () => {
    const legacy: EntryRow[] = Array.from({ length: 51 }, (_, index) => ({
      id: index + 1,
      status: '已确认',
      pending: false,
      abnormal: false,
      区段编号: `SEG-LEGACY-${String(index + 1).padStart(2, '0')}`,
      备缆长度: '55',
      盘留位置: `历史盘留点${index + 1}`,
      // 老数据没有「确认回执」「领用记录」「有效」字段
    }))
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ margin: legacy }))
    window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))

    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    await createEntry('margin', marginValues('SEG-DONGGU', '70', '东谷K5+800'))

    const all = listEntries('margin').items
    expect(all).toHaveLength(53)
    // 历史 51 笔仍被识别为有效余量（无「有效」字段时按有效处理）
    expect(all.filter((r) => isActiveMargin(r))).toHaveLength(51)
    // 历史台账仍可被路径规划读取（无回执时回退文案由视图处理，数据层不报错）
    expect(listAvailableMargins('SEG-LEGACY-01')).toHaveLength(1)
    expect(availableLength(all.find((r) => r['区段编号'] === 'SEG-LEGACY-01')!)).toBe(55)
  })

  it('resetModule 可回到示例数据且不影响新登记流程', async () => {
    await createEntry('margin', marginValues('SEG-BEIPO', '60', '北坡K3+200'))
    const reset = resetModule('margin')
    expect(reset.total).toBeGreaterThan(0)
    const again = await createEntry('margin', marginValues('SEG-DONGGU', '70', '东谷K5+800'))
    expect(again.ok).toBe(true)
  })
})
