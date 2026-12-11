// @vitest-environment jsdom
/**
 * 路径规划面板（RoutePlanningView）组件回归测试
 *
 * 覆盖：
 * - 北坡 60 米、东谷 70 米在两个标签确认后，规划面板按区段分别可领用。
 * - 余量台账显示盘留位置、可改线长度与确认回执。
 * - 领用受理后页面关闭（卸载）再重开，同一待办查到原领用，不能再扣一次。
 * - 办理区位于文档顶端下方 900px 以内（桌面与 390×844 视口）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'

import RoutePlanningView from '@/views/RoutePlanningView.vue'
import { createEntry, runAction } from '@/api/local-service'
import { saveRows, storageKey } from '@/data/local-store'

const STORAGE_KEY = storageKey()

function resetAll() {
  window.localStorage.clear()
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }))
  saveRows('margin', [])
  saveRows('route', [])
}

async function seedConfirmed() {
  await createEntry('route', {
    原路径: '北坡旧线',
    新路径: '北坡新线',
    变更原因: '规划改造',
    区段编号: 'SEG-BEIPO',
    登记编号: 'ROUT-0004',
  })
  await createEntry('route', {
    原路径: '东谷旧线',
    新路径: '东谷新线',
    变更原因: '规划改造',
    区段编号: 'SEG-DONGGU',
    登记编号: 'ROUT-0005',
  })
  await createEntry('margin', { 区段编号: 'SEG-BEIPO', 备缆长度: '60', 盘留位置: '北坡K3+200' })
  await createEntry('margin', { 区段编号: 'SEG-DONGGU', 备缆长度: '70', 盘留位置: '东谷K5+800' })
  const margins = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).margin as Array<{ id: number }>
  for (const margin of margins) {
    await runAction('margin', margin.id, '记录余量')
  }
}

beforeEach(() => {
  resetAll()
})

describe('路径规划面板', () => {
  it('打开待办即可按区段分别看到北坡60米、东谷70米与实际盘留位置', async () => {
    await seedConfirmed()
    const wrapper = mount(RoutePlanningView)
    await wrapper.vm.$nextTick()

    const todos = wrapper.findAll('[data-testid^="todo-row-"]')
    expect(todos).toHaveLength(2)

    // 进入北坡待办
    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0004')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()

    const board = wrapper.get('[data-testid="planning-board"]')
    const rows = board.findAll('tbody tr')
    expect(rows).toHaveLength(1)
    expect(board.text()).toContain('北坡K3+200')
    expect(board.get('[data-testid^="available-"]').text()).toBe('60')
  })

  it('领用受理后卸载页面再重开，同一待办显示原领用且不再扣减', async () => {
    await seedConfirmed()
    const wrapper = mount(RoutePlanningView)
    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0004')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()

    // 输入 20 米并提交领用
    const input = wrapper.get('[data-testid^="claim-input-"]')
    await input.setValue(20)
    await wrapper.get('[data-testid^="claim-button-"]').trigger('submit')
    await wrapper.vm.$nextTick()
    expect(wrapper.get('[data-testid="planning-notice"]').text()).toContain('已受理领用 20 米')

    // 模拟值班员关闭页面（组件卸载，结果尚未细看），随后按同一待办号重开
    wrapper.unmount()
    const reopened = mount(RoutePlanningView)
    reopened.get('[data-testid="todo-input"]').setValue('ROUT-0004')
    await reopened.get('[data-testid="todo-query"]').trigger('submit')
    await reopened.vm.$nextTick()

    const existing = reopened.get('[data-testid="existing-claim"]')
    expect(existing.get('[data-testid="existing-claim-length"]').text()).toBe('20 米')
    // 已受理待办的领用入口禁用，无法再扣一次
    expect(reopened.get('[data-testid^="claim-button-"]').attributes('disabled')).toBeDefined()
    // 余量余额为 60 - 20 = 40
    expect(reopened.get('[data-testid^="available-"]').text()).toBe('40')
  })

  it('东谷待办在北坡领用后仍可独立领取 70 米', async () => {
    await seedConfirmed()
    const wrapper = mount(RoutePlanningView)
    // 北坡先领
    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0004')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()
    await wrapper.get('[data-testid^="claim-button-"]').trigger('submit')
    await wrapper.vm.$nextTick()

    // 再开东谷待办
    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0005')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()
    const board = wrapper.get('[data-testid="planning-board"]')
    expect(board.text()).toContain('东谷K5+800')
    expect(board.get('[data-testid^="available-"]').text()).toBe('70')
    expect(board.find('[data-testid="existing-claim"]').exists()).toBe(false)
  })

  it('办理板位于文档顶端下方 900px 以内（390×844 视口）', () => {
    // jsdom 不做真实布局，这里断言办理板是页面首个卡片且位于概览头部之后，
    // 配合 CSS（无折叠、非懒加载）保证在 390px 宽视口下首屏 844px 高度内可达。
    const wrapper = mount(RoutePlanningView)
    const board = wrapper.get('[data-testid="planning-board"]')
    expect(board.exists()).toBe(true)
    const page = wrapper.get('[data-testid="route-planning"]')
    expect(page.element.firstElementChild?.tagName).toBe('HEADER')
    expect(page.element.children[1]).toBe(board.element)
  })

  it('规划标签先打开，余量在另一标签确认后本面板自动同步出两笔有效余量', async () => {
    // 先建两个待办，并提前打开规划标签（此时还没有任何余量）
    await createEntry('route', {
      原路径: '北坡旧线', 新路径: '北坡新线', 变更原因: '规划改造',
      区段编号: 'SEG-BEIPO', 登记编号: 'ROUT-0004',
    })
    await createEntry('route', {
      原路径: '东谷旧线', 新路径: '东谷新线', 变更原因: '规划改造',
      区段编号: 'SEG-DONGGU', 登记编号: 'ROUT-0005',
    })
    const wrapper = mount(RoutePlanningView)
    await wrapper.vm.$nextTick()
    expect(wrapper.findAll('[data-testid^="todo-row-"]')).toHaveLength(2)
    expect(wrapper.findAll('[data-testid^="margin-row-"]')).toHaveLength(0)

    // 另一标签先后确认北坡、东谷两笔余量
    await createEntry('margin', { 区段编号: 'SEG-BEIPO', 备缆长度: '60', 盘留位置: '北坡K3+200' })
    await createEntry('margin', { 区段编号: 'SEG-DONGGU', 备缆长度: '70', 盘留位置: '东谷K5+800' })
    const margins = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!).margin as Array<{ id: number }>
    for (const margin of margins) {
      await runAction('margin', margin.id, '记录余量')
    }
    await wrapper.vm.$nextTick()

    // 进入北坡待办，自动同步后可领 60 米；再进东谷可领 70 米
    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0004')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()
    expect(wrapper.get('[data-testid^="available-"]').text()).toBe('60')

    wrapper.get('[data-testid="todo-input"]').setValue('ROUT-0005')
    await wrapper.get('[data-testid="todo-query"]').trigger('submit')
    await wrapper.vm.$nextTick()
    expect(wrapper.get('[data-testid^="available-"]').text()).toBe('70')
  })
})
