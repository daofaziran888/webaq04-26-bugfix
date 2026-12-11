/**
 * 路径规划办理 — 路径变更待办与余量台账的核对/领用逻辑。
 *
 * writer: route（路径变更待办）、margin（余量登记）
 * consumer: 路径规划面板
 */
import type { EntryRow } from '@/data/types'
import {
  availableLength,
  availableMarginsForRoute,
  claimedLength,
  findClaimByRouteNo,
  parseCableLength,
  type MarginClaimRecord,
} from './margin'

export interface RouteTodo {
  route: EntryRow
  routeNo: string
  segmentId: string
  /** 该待办此前已受理的领用（可能为空）。 */
  claim?: MarginClaimRecord
  /** 该区段当前可领用的有效余量（按盘留位置分别列出）。 */
  margins: Array<{
    row: EntryRow
    marginId: number
    coilLocation: string
    totalLength: number
    claimed: number
    available: number
    receipt: string
  }>
  /** 该待办是否已经领用过（幂等：重开同一待办不能再扣一次）。 */
  claimed: boolean
}

/** 路径变更待办号：优先用登记编号，缺失时回退到记录 id。 */
export function routeTodoNo(route: EntryRow): string {
  const code = String(route['登记编号'] ?? '').trim()
  return code || `ROUTE-${route.id}`
}

/** 从路径变更记录中解析其办理的区段编号（原路径/新路径里携带的区段号）。 */
export function routeSegmentId(route: EntryRow): string {
  return String(route['区段编号'] ?? '').trim()
}

/** 未办结的路径变更都作为待办处理。 */
export function isOpenTodo(route: EntryRow): boolean {
  return route.status !== '已撤回'
}

/**
 * 汇总每个路径待办可领用的有效余量。
 * 余量按区段分别领取，并给出实际盘留位置，供路径变更面板与余量台账核对可改线长度。
 */
export function buildRouteTodos(routes: EntryRow[], margins: EntryRow[]): RouteTodo[] {
  return routes.filter(isOpenTodo).map((route) => {
    const routeNo = routeTodoNo(route)
    const segmentId = routeSegmentId(route)
    const claim = findClaimByRouteNo(margins, routeNo)
    const marginsForSegment = availableMarginsForRoute(margins, segmentId).map((row) => ({
      row,
      marginId: Number(row.id),
      coilLocation: String(row['盘留位置'] ?? ''),
      totalLength: parseCableLength(row['备缆长度']),
      claimed: claimedLength(row),
      available: availableLength(row),
      receipt: String(row['确认回执'] ?? ''),
    }))
    return {
      route,
      routeNo,
      segmentId,
      claim,
      margins: marginsForSegment,
      claimed: !!claim,
    }
  })
}

/** 单个路径待办（按待办号）的可领用余量与已受理领用。 */
export function describeRouteTodo(
  routeNo: string,
  routes: EntryRow[],
  margins: EntryRow[],
): RouteTodo | undefined {
  return buildRouteTodos(routes, margins).find((todo) => todo.routeNo === routeNo)
}
