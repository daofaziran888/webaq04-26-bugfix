import { MODULE_BY_KEY } from '@/data/modules'
import {
  allRows,
  listRows,
  resetRows,
  updateRows,
} from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import {
  availableLength,
  buildConfirmReceipt,
  findClaimByRouteNo,
  isActiveMargin,
  readClaims,
  supersedeSamePoint,
  type MarginClaimRecord,
} from '@/domain/margin'
import { buildRouteTodos, routeTodoNo, type RouteTodo } from '@/domain/route-planning'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export async function createEntry(key: string, values: Record<string, string>): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  // 事务内重新读取最新数据，两个标签并行登记时各自的新记录都会保留。
  return updateRows<ActionResult>(key, (rows) => {
    const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
    const entry: EntryRow = {
      id,
      ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
      status: meta.statuses[0],
      pending: true,
      abnormal: false,
    }
    return { rows: [...rows, entry], result: { ok: true, message: `${meta.entity}已登记` } }
  })
}

export async function runAction(key: string, id: number, action: string): Promise<ActionResult> {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  return updateRows<ActionResult>(key, (rows) => {
    const index = rows.findIndex((row) => Number(row.id) === id)
    if (index < 0) {
      return { rows, result: { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` } }
    }
    const hold = meta.hold
    if (hold && action === hold.action) {
      const link = rows[index][hold.match_field]
      if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
        return { rows, result: { ok: false, message: hold.message } }
      }
    }
    const lastStatus = meta.statuses[meta.statuses.length - 1]
    const updated: EntryRow = {
      ...rows[index],
      status: target,
      pending: target !== lastStatus && target !== '已确认',
      abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
    }

    let next = [...rows]
    next[index] = updated

    // 余量确认：同盘留点的更正只保留一份有效结果，并落确认回执（兼容已有回执）。
    if (key === 'margin' && target === '已确认') {
      const segmentId = String(updated['区段编号'] ?? '')
      const coilLocation = String(updated['盘留位置'] ?? '')
      next = supersedeSamePoint(next, id, segmentId, coilLocation)
      const confirmedIndex = next.findIndex((row) => Number(row.id) === id)
      next[confirmedIndex] = {
        ...next[confirmedIndex],
        有效: true,
        确认回执: buildConfirmReceipt(updated),
      }
    }

    return {
      rows: next,
      result: { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` },
    }
  })
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

// ============================================================
// 余量领用（路径规划办理）：按区段分别领用，按待办号幂等
// ============================================================

export interface ClaimMarginInput {
  /** 路径变更待办号（同一待办重复打开用它找回原领用）。 */
  routeNo: string
  /** 余量记录 id。 */
  marginId: number
  /** 本次申请领用长度（米）。 */
  length: number
}

export interface ClaimMarginResult extends ActionResult {
  claim?: MarginClaimRecord
}

/** 查询某路径待办已经受理的领用；没有则返回 undefined（重开页面也能查到原领用）。 */
export function getRouteClaim(routeNo: string): MarginClaimRecord | undefined {
  return findClaimByRouteNo(listRows('margin'), routeNo)
}

/** 列出某路径待办（区段）当前可领用的有效余量，按盘留位置分别返回。 */
export function listAvailableMargins(segmentId: string): EntryRow[] {
  return listRows('margin')
    .filter((row) => isActiveMargin(row) && String(row['区段编号'] ?? '') === segmentId)
    .filter((row) => availableLength(row) > 0)
}

/** 全部路径待办及其可领用余量，供路径规划面板办理。 */
export function listRouteTodos(): RouteTodo[] {
  return buildRouteTodos(listRows('route'), listRows('margin'))
}

/** 单个路径待办详情（含已受理领用与各盘留点可改线长度）。 */
export function getRouteTodo(routeNo: string): RouteTodo | undefined {
  return listRouteTodos().find((todo) => todo.routeNo === routeNo)
}

/**
 * 受理一次余量领用。
 * - 同一待办号已领用过：直接返回原领用，不再扣减（幂等，页面提前关闭也安全）。
 * - 同盘留点的有效余量只剩一份，重复更正不会产生两份可领余量。
 * - 申请长度超过当前可领用量时拒绝受理。
 */
export async function claimMargin(input: ClaimMarginInput): Promise<ClaimMarginResult> {
  const routeNo = input.routeNo.trim()
  if (!routeNo) return { ok: false, message: '缺少路径待办号，无法受理领用' }
  const length = Number(input.length)
  if (!Number.isFinite(length) || length <= 0) {
    return { ok: false, message: '领用长度必须是大于 0 的数字' }
  }
  return updateRows<ClaimMarginResult>('margin', (rows) => {
    // 1) 幂等：同一待办已经受理过，原样找回，不再扣一次。
    const existing = findClaimByRouteNo(rows, routeNo)
    if (existing) {
      return {
        rows,
        result: {
          ok: true,
          message: `该待办已受理领用 ${existing.length} 米，原领用回执 ${existing.receipt}`,
          claim: existing,
        },
      }
    }

    // 2) 校验待办存在并解析其区段。
    const route = listRows('route').find((item) => routeTodoNo(item) === routeNo)
    if (!route) {
      return { rows, result: { ok: false, message: `没有找到待办号 ${routeNo} 的路径变更` } }
    }
    const segmentId = String(route['区段编号'] ?? '')

    // 3) 定位目标余量，必须是该待办区段下仍有效的盘留点。
    const index = rows.findIndex((row) => Number(row.id) === Number(input.marginId))
    if (index < 0) {
      return { rows, result: { ok: false, message: '没有找到对应的余量记录' } }
    }
    const target = rows[index]
    if (!isActiveMargin(target)) {
      return { rows, result: { ok: false, message: '该余量已失效或撤回，不能领用' } }
    }
    if (String(target['区段编号'] ?? '') !== segmentId) {
      return { rows, result: { ok: false, message: '该余量不属于当前路径待办的区段' } }
    }
    const available = availableLength(target)
    if (length > available) {
      return {
        rows,
        result: { ok: false, message: `可领用量仅 ${available} 米，无法受理 ${length} 米` },
      }
    }

    // 4) 落账：在该余量上追加一笔带回执的领用记录。
    const receipt = `CLM-RCP-${String(target.id).padStart(4, '0')}-${Date.now()}`
    const claim: MarginClaimRecord = {
      routeNo,
      length,
      receipt,
      claimedAt: new Date().toISOString(),
    }
    const next = [...rows]
    next[index] = { ...target, 领用记录: [...readClaims(target), claim] }
    return {
      rows: next,
      result: { ok: true, message: `已受理领用 ${length} 米，回执 ${receipt}`, claim },
    }
  })
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
