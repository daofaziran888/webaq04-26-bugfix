import type { EntryRow } from '@/data/types'

export const MODULE = 'margin'
export const ENTITY = '余量记录'
export const NAME = '余量记录'
export const OPERATION_TERM = "记录余量"
export const FIELDS = ["区段编号", "备缆长度", "盘留位置", "登记编号", "负责人", "生效版本", "附注"]
export const REQUIRED_FIELDS = ["区段编号", "备缆长度", "盘留位置"]
export const STATUS_ORDER = ["草稿", "待确认", "已确认", "已撤回"]
export const ACTION_RULES: Record<string, string> = {"记录余量": "已确认", "提交确认": "待确认", "撤回记录": "已撤回"}

// 余量领用的最小可支持长度（米），与跨模块规划建议阈值保持一致。
export const MIN_USABLE_LENGTH = 50

export function validate(values: Record<string, string>): string[] {
  return REQUIRED_FIELDS.filter((field) => !values[field]?.trim())
}

export function actionTarget(action: string): string | undefined {
  return ACTION_RULES[action]
}

export function domainSnapshot(rows: EntryRow[]) {
  return {
    module: MODULE,
    entity: ENTITY,
    artifact: `${ENTITY}状态记录`,
    count: rows.length,
    abnormal: rows.filter((row) => row.abnormal).length,
    byStatus: Object.fromEntries(
      STATUS_ORDER.map((status) => [status, rows.filter((row) => row.status === status).length]),
    ),
  }
}

// ============================================================
// 余量有效性、盘留位置去重与领用（含幂等）领域规则
// ============================================================

/** 解析「备缆长度」：兼容 60 / "60米" / "60 m" 等写法，无法识别按 0 处理。 */
export function parseCableLength(raw: unknown): number {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : 0
  const matched = String(raw ?? '').match(/-?\d+(\.\d+)?/)
  if (!matched) return 0
  const value = parseFloat(matched[0])
  return Number.isNaN(value) ? 0 : value
}

/** 有效余量：已确认且未被同盘留点的后续更正顶替。 */
export function isActiveMargin(row: EntryRow): boolean {
  return row.status === '已确认' && row['有效'] !== false
}

/** 同盘留点判定：区段编号 + 盘留位置同时一致。 */
export function sameCoilPoint(row: EntryRow, segmentId: string, coilLocation: string): boolean {
  return String(row['区段编号'] ?? '') === segmentId && String(row['盘留位置'] ?? '') === coilLocation
}

export interface MarginClaimRecord {
  routeNo: string
  length: number
  receipt: string
  claimedAt: string
}

/** 读取一条余量上已受理的领用记录（历史数据可能没有该字段）。 */
export function readClaims(row: EntryRow): MarginClaimRecord[] {
  const raw = row['领用记录']
  return Array.isArray(raw) ? (raw as MarginClaimRecord[]) : []
}

/** 该余量已领用的总长度。 */
export function claimedLength(row: EntryRow): number {
  return readClaims(row).reduce((sum, item) => sum + (Number(item.length) || 0), 0)
}

/** 该余量当前还能领用的长度。 */
export function availableLength(row: EntryRow): number {
  return Math.max(0, parseCableLength(row['备缆长度']) - claimedLength(row))
}

/** 按路径待办号查找该待办已经受理的领用（重新打开同一待办时用它找回原领用）。 */
export function findClaimByRouteNo(rows: EntryRow[], routeNo: string): MarginClaimRecord | undefined {
  for (const row of rows) {
    const hit = readClaims(row).find((item) => item.routeNo === routeNo)
    if (hit) return hit
  }
  return undefined
}

/** 列出某路径待办（按区段）当前可领用的有效余量。 */
export function availableMarginsForRoute(rows: EntryRow[], segmentId: string): EntryRow[] {
  return rows
    .filter((row) => isActiveMargin(row) && String(row['区段编号'] ?? '') === segmentId)
    .filter((row) => availableLength(row) > 0)
}

/**
 * 同盘留点两笔更正同时确认时，只保留一份有效结果：
 * 把该盘留点上此前的有效余量标记为已撤回（失效），新确认的成为唯一有效记录。
 * 不同盘留位置、原确认回执均保持原样。
 */
export function supersedeSamePoint(
  rows: EntryRow[],
  nextId: number,
  segmentId: string,
  coilLocation: string,
): EntryRow[] {
  return rows.map((row) => {
    if (
      Number(row.id) === nextId ||
      !isActiveMargin(row) ||
      !sameCoilPoint(row, segmentId, coilLocation)
    ) {
      return row
    }
    return { ...row, status: '已撤回', pending: false, abnormal: false, 有效: false }
  })
}

/** 生成确认回执，兼容老数据：已带回执的记录不覆盖。 */
export function buildConfirmReceipt(row: EntryRow): string {
  const existing = String(row['确认回执'] ?? '')
  if (existing) return existing
  return `MARG-RCP-${String(row.id).padStart(4, '0')}`
}
