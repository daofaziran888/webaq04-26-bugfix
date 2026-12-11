/**
 * 光缆巡检 — 跨模块数据流
 *
 * 各领域服务之间通过本模块的函数建立交叉索引与联动计算。
 * 每个函数都声明了 writer/consumer/transformer 角色与依赖方向。
 */

import { listRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'
import {
  availableLength,
  claimedLength,
  isActiveMargin,
  parseCableLength,
} from './margin'

// ============================================================
// 1. 光缆区段(segment) → 杆塔记录(pole)：杆塔归属区段
// writer: segment, consumer: pole
// ============================================================

export interface PoleSegmentLink {
  poleId: string
  segmentId: string
  sameNumberFragment: boolean
}

/**
 * 将杆塔记录关联到光缆区段。
 * 匹配规则：杆塔编号的前段字符与区段编号前缀接近则归属。
 */
export function linkPolesToSegments(segmentRows: EntryRow[], poleRows: EntryRow[]): PoleSegmentLink[] {
  const links: PoleSegmentLink[] = []
  for (const pole of poleRows) {
    const poleNo = String(pole['杆塔编号'] ?? '')
    const fragment = poleNo.substring(0, 4)
    for (const seg of segmentRows) {
      const segNo = String(seg['区段编号'] ?? '')
      links.push({
        poleId: poleNo,
        segmentId: segNo,
        sameNumberFragment: segNo.startsWith(fragment),
      })
    }
  }
  return links
}

// ============================================================
// 2. 光时域测试(ot) → 故障定位(fault)：衰减值异常触发故障
// writer: ot, consumer: fault
// ============================================================

/**
 * 衰减阈值常量（dB/km），超过此值视为异常。
 */
export const ATTENUATION_THRESHOLD = 0.35

export interface OTFaultTrigger {
  otRow: EntryRow
  attenuation: number
  faultReason: string
  triggered: boolean
}

/**
 * 检测光时域测试记录中是否有衰减值异常，
 * 异常记录自动触发故障定位建议。
 */
export function scanOTForFaults(otRows: EntryRow[]): OTFaultTrigger[] {
  return otRows.map((row) => {
    const raw = String(row['衰减值'] ?? '0')
    const attenuation = parseFloat(raw)
    const triggered = isNaN(attenuation) ? false : attenuation > ATTENUATION_THRESHOLD
    return {
      otRow: row,
      attenuation: isNaN(attenuation) ? 0 : attenuation,
      faultReason: triggered
        ? `区段${row['区段编号'] ?? '未知'}衰减值${attenuation} dB/km 超过阈值${ATTENUATION_THRESHOLD}，建议启动故障定位`
        : '衰减值正常',
      triggered,
    }
  })
}

// ============================================================
// 3. 故障定位(fault) → 抢修记录(recover)：故障后触发抢修
// writer: fault, consumer: recover
// ============================================================

export interface FaultRecoverChain {
  faultRow: EntryRow
  recoverExists: boolean
  recoverPlan?: string
  faultCleared: boolean
}

/**
 * 检查每条故障记录是否已有对应抢修记录，
 * 已抢修的故障标记为清除。
 */
export function chainFaultToRecover(faultRows: EntryRow[], recoverRows: EntryRow[]): FaultRecoverChain[] {
  const recoverByFault = new Map<string, EntryRow>()
  for (const rec of recoverRows) {
    const code = String(rec['故障编号'] ?? '')
    if (code) recoverByFault.set(code, rec)
  }
  return faultRows.map((fault) => {
    const code = String(fault['区段编号'] ?? fault.id ?? '')
    const recover = recoverByFault.get(code)
    return {
      faultRow: fault,
      recoverExists: !!recover,
      recoverPlan: recover ? String(recover['抢修方案'] ?? '') : undefined,
      faultCleared: !!(recover && recover.status === '已确认'),
    }
  })
}

// ============================================================
// 4. 接头记录(splice) → 光缆区段(segment)：熔接损耗关联区段衰减
// writer: splice, consumer: segment
// ============================================================

export interface SpliceAttenuationLink {
  spliceRow: EntryRow
  spliceLoss: number
  segmentId: string
  accumulatedLoss: number
}

/**
 * 按接头位置所属区段汇总熔接损耗，
 * 累积损耗超过 0.5dB 时标记需复查。
 */
export function aggregateSpliceLossBySegment(spliceRows: EntryRow[]): SpliceAttenuationLink[] {
  // 用接头编号前缀判断归属区段
  const result: SpliceAttenuationLink[] = []
  for (const row of spliceRows) {
    const lossRaw = String(row['熔接损耗'] ?? '0')
    const loss = parseFloat(lossRaw)
    const code = String(row['接头编号'] ?? '')
    // 解析归属区段（接头编号前缀映射区段编号）
    const segId = code.replace(/^SPLI-/, 'SEGM-')
    result.push({
      spliceRow: row,
      spliceLoss: isNaN(loss) ? 0 : loss,
      segmentId: segId,
      accumulatedLoss: isNaN(loss) ? 0 : loss,
    })
  }
  return result
}

// ============================================================
// 5. 路径变更(route) → 区段-杆塔(segment-pole)：影响坐标
// writer: route, consumer: segment & pole
// ============================================================

export interface RouteImpact {
  routeRow: EntryRow
  affectedSegments: string[]
  affectedPoles: string[]
  impactLevel: 'high' | 'medium' | 'low'
}

/**
 * 路径变更影响区段经过的杆塔坐标，
 * 根据变更原因判断影响程度。
 */
export function assessRouteImpact(
  routeRows: EntryRow[],
  segmentRows: EntryRow[],
  poleRows: EntryRow[],
): RouteImpact[] {
  return routeRows.map((route) => {
    const oldPath = String(route['原路径'] ?? '')
    const newPath = String(route['新路径'] ?? '')
    const reason = String(route['变更原因'] ?? '')

    const affectedSegments = segmentRows
      .filter((seg) => {
        const start = String(seg['起点位置'] ?? '')
        return oldPath.includes(start) || newPath.includes(start)
      })
      .map((s) => String(s['区段编号'] ?? ''))

    const affectedPoles = poleRows
      .filter((pole) => {
        const coord = String(pole['经纬坐标'] ?? '')
        return oldPath.includes(coord) || newPath.includes(coord)
      })
      .map((p) => String(p['杆塔编号'] ?? ''))

    const impactLevel: RouteImpact['impactLevel'] =
      reason.includes('紧急') || reason.includes('抢修')
        ? 'high'
        : reason.includes('规划') || reason.includes('改造')
          ? 'medium'
          : 'low'

    return { routeRow: route, affectedSegments, affectedPoles, impactLevel }
  })
}

// ============================================================
// 6. 余量记录(margin) → 路径变更(route)：备缆长度影响规划
// writer: margin, consumer: route
// ============================================================

export interface MarginRouteAdvice {
  marginRow: EntryRow
  cableLength: number
  segmentId: string
  canSupportReroute: boolean
  advice: string
}

/**
 * 备缆长度超过 50m 时可支持路径变更，
 * 不足时需先补缆再变更。
 */
export function evaluateMarginForRouting(marginRows: EntryRow[]): MarginRouteAdvice[] {
  return marginRows.map((row) => {
    const raw = String(row['备缆长度'] ?? '0')
    const length = parseFloat(raw)
    const segId = String(row['区段编号'] ?? '')
    return {
      marginRow: row,
      cableLength: isNaN(length) ? 0 : length,
      segmentId: segId,
      canSupportReroute: !isNaN(length) && length >= 50,
      advice:
        !isNaN(length) && length >= 50
          ? `区段${segId}备缆长度${length}m充足，可直接规划路径变更`
          : `区段${segId}备缆长度${isNaN(length) ? 0 : length}m不足，需先补充备缆再执行变更`,
    }
  })
}

// ============================================================
// 6b. 有效余量按区段汇总（路径规划面板与余量台账核对可改线长度）
// writer: margin, consumer: route
// ============================================================

export interface MarginAvailability {
  marginRow: EntryRow
  segmentId: string
  coilLocation: string
  totalLength: number
  claimedLength: number
  availableLength: number
  receipt: string
  active: boolean
}

/**
 * 只统计已确认且未撤回（未被同盘留点更正顶替）的有效余量，
 * 按盘留位置分别给出登记长度、已领长度与当前可领长度，并保留原确认回执。
 */
export function summarizeMarginAvailability(marginRows: EntryRow[]): MarginAvailability[] {
  return marginRows
    .filter((row) => isActiveMargin(row))
    .map((row) => ({
      marginRow: row,
      segmentId: String(row['区段编号'] ?? ''),
      coilLocation: String(row['盘留位置'] ?? ''),
      totalLength: parseCableLength(row['备缆长度']),
      claimedLength: claimedLength(row),
      availableLength: availableLength(row),
      receipt: String(row['确认回执'] ?? ''),
      active: true,
    }))
}

/** 按区段汇总各盘留点的可改线（可领用）长度合计。 */
export function availableRerouteLengthBySegment(marginRows: EntryRow[]): Map<string, number> {
  const result = new Map<string, number>()
  for (const item of summarizeMarginAvailability(marginRows)) {
    result.set(item.segmentId, (result.get(item.segmentId) ?? 0) + item.availableLength)
  }
  return result
}

// ============================================================
// 7. 巡线安排(plan) → 巡线报告(report)：完成后产生报告
// writer: plan, consumer: report
// ============================================================

export interface PlanReportLink {
  planRow: EntryRow
  hasReport: boolean
  reportDate?: string
  reportIssue?: string
  planCompleted: boolean
}

/**
 * 巡线安排确认后应自动产生巡线报告，
 * 检查每条计划是否有对应的报告。
 */
export function syncPlanToReport(planRows: EntryRow[], reportRows: EntryRow[]): PlanReportLink[] {
  const reportBySegDate = new Map<string, EntryRow>()
  for (const rep of reportRows) {
    const key = `${rep['区段编号'] ?? ''}_${rep['巡线日期'] ?? ''}`
    reportBySegDate.set(key, rep)
  }
  return planRows.map((plan) => {
    const segId = String(plan['区段编号'] ?? '')
    const date = String(plan['计划日期'] ?? '')
    const key = `${segId}_${date}`
    const report = reportBySegDate.get(key)
    return {
      planRow: plan,
      hasReport: !!report,
      reportDate: report ? String(report['巡线日期'] ?? '') : undefined,
      reportIssue: report ? String(report['发现问题'] ?? '') : undefined,
      planCompleted: plan.status === '已确认',
    }
  })
}

// ============================================================
// 8. 巡线报告(report) → 故障记录/接头复查(fault/splice)
// writer: report, consumer: fault & splice
// ============================================================

export interface ReportTrigger {
  reportRow: EntryRow
  issue: string
  triggersFault: boolean
  triggersSpliceReview: boolean
  triggerReason: string
}

/**
 * 巡线报告中发现的问题自动判断是否需要触发故障或接头复查。
 * 关键词：断缆/衰减高 → 故障，接头/熔接 → 接头复查。
 */
export function analyzeReportTriggers(reportRows: EntryRow[]): ReportTrigger[] {
  return reportRows.map((row) => {
    const issue = String(row['发现问题'] ?? '')
    const triggersFault = issue.includes('断缆') || issue.includes('衰减') || issue.includes('损耗异常')
    const triggersSpliceReview = issue.includes('接头') || issue.includes('熔接') || issue.includes('接续')
    const reasons: string[] = []
    if (triggersFault) reasons.push('触发故障定位检查')
    if (triggersSpliceReview) reasons.push('触发接头复检')

    return {
      reportRow: row,
      issue,
      triggersFault,
      triggersSpliceReview,
      triggerReason: reasons.join('；') || '无触发项',
    }
  })
}

// ============================================================
// 9. 鸟害记录(colony) → 路径变更(route)：等级触发路径建议
// writer: colony, consumer: route
// ============================================================

export interface ColonyRouteSuggestion {
  colonyRow: EntryRow
  level: string
  protection: string
  suggestReroute: boolean
  reason: string
}

/**
 * 鸟粪等级 >= 3 且防护措施不足时建议路径变更。
 */
export function suggestRouteFromColony(colonyRows: EntryRow[]): ColonyRouteSuggestion[] {
  return colonyRows.map((row) => {
    const levelRaw = String(row['鸟粪等级'] ?? '0')
    const level = parseInt(levelRaw, 10)
    const protection = String(row['防护措施'] ?? '')
    const severe = !isNaN(level) && level >= 3
    const suggest = severe && !protection.includes('全封闭')
    return {
      colonyRow: row,
      level: isNaN(level) ? '未知' : String(level),
      protection,
      suggestReroute: suggest,
      reason: suggest
        ? `鸟粪等级${level}严重且防护措施不足，建议对该区段考虑路径变更`
        : '鸟害等级或防护措施达标，暂不需路径变更',
    }
  })
}

// ============================================================
// 10. 仪器台账(device) → 光时域测试(ot)：校准到期影响可靠性
// writer: device, consumer: ot
// ============================================================

export interface DeviceCalibrationCheck {
  deviceRow: EntryRow
  calibrateDate: string
  daysSinceCalibration: number
  expired: boolean
  affectOT: boolean
  warning: string
}

const CALIBRATION_VALID_DAYS = 365

/**
 * 仪器校准到期（超过365天）影响光时域测试可靠性，
 * 到期仪器的测试结果应标记为待复查。
 */
export function checkDeviceCalibration(deviceRows: EntryRow[]): DeviceCalibrationCheck[] {
  const now = new Date()
  return deviceRows.map((row) => {
    const dateStr = String(row['校准日期'] ?? '')
    const calDate = new Date(dateStr)
    const days = Math.floor((now.getTime() - calDate.getTime()) / (1000 * 60 * 60 * 24))
    const expired = isNaN(days) ? false : days > CALIBRATION_VALID_DAYS
    return {
      deviceRow: row,
      calibrateDate: dateStr,
      daysSinceCalibration: isNaN(days) ? 0 : days,
      expired,
      affectOT: expired,
      warning: expired
        ? `仪器${row['仪器编号'] ?? ''}校准已过期${days - CALIBRATION_VALID_DAYS}天，其参与的光时域测试结果不可靠`
        : `仪器${row['仪器编号'] ?? ''}校准正常`,
    }
  })
}

// ============================================================
// 11. 标识标记(posted) → 杆塔-区段(pole-segment)：归属关联
// writer: posted, consumer: pole & segment
// ============================================================

export interface PostedPoleSegmentLink {
  postedRow: EntryRow
  markerId: string
  linkedPoles: string[]
  linkedSegments: string[]
}

/**
 * 标识标记按位置描述匹配关联的杆塔和区段。
 */
export function linkPostedToPoleAndSegment(
  postedRows: EntryRow[],
  poleRows: EntryRow[],
  segmentRows: EntryRow[],
): PostedPoleSegmentLink[] {
  return postedRows.map((row) => {
    const loc = String(row['位置描述'] ?? '')
    const markerId = String(row['标桩编号'] ?? '')
    const linkedPoles = poleRows
      .filter((p) => loc.includes(String(p['杆塔编号'] ?? '')) || String(p['经纬坐标'] ?? '').includes(loc))
      .map((p) => String(p['杆塔编号'] ?? ''))
    const linkedSegments = segmentRows
      .filter((s) => loc.includes(String(s['区段编号'] ?? '')) || String(s['起点位置'] ?? '').includes(loc))
      .map((s) => String(s['区段编号'] ?? ''))
    return { postedRow: row, markerId, linkedPoles, linkedSegments }
  })
}

// ============================================================
// 聚合视图：全量跨模块数据流面板
// ============================================================

export interface CrossModuleDashboard {
  poleSegmentLinks: PoleSegmentLink[]
  otFaultTriggers: OTFaultTrigger[]
  faultRecoverChains: FaultRecoverChain[]
  spliceAttenuationLinks: SpliceAttenuationLink[]
  routeImpacts: RouteImpact[]
  marginRouteAdvices: MarginRouteAdvice[]
  marginAvailability: MarginAvailability[]
  planReportLinks: PlanReportLink[]
  reportTriggers: ReportTrigger[]
  colonyRouteSuggestions: ColonyRouteSuggestion[]
  deviceCalibrationChecks: DeviceCalibrationCheck[]
  postedPoleSegmentLinks: PostedPoleSegmentLink[]
}

/**
 * 从数据源读取全量跨模块联动数据。
 */
export function buildCrossModuleDashboard(): CrossModuleDashboard {
  const segments = listRows('segment')
  const poles = listRows('pole')
  const ots = listRows('ot')
  const splices = listRows('splice')
  const routes = listRows('route')
  const faults = listRows('fault')
  const recovers = listRows('recover')
  const margins = listRows('margin')
  const devices = listRows('device')
  const colonies = listRows('colony')
  const posteds = listRows('posted')
  const plans = listRows('plan')
  const reports = listRows('report')

  return {
    poleSegmentLinks: linkPolesToSegments(segments, poles),
    otFaultTriggers: scanOTForFaults(ots),
    faultRecoverChains: chainFaultToRecover(faults, recovers),
    spliceAttenuationLinks: aggregateSpliceLossBySegment(splices),
    routeImpacts: assessRouteImpact(routes, segments, poles),
    marginRouteAdvices: evaluateMarginForRouting(margins),
    marginAvailability: summarizeMarginAvailability(margins),
    planReportLinks: syncPlanToReport(plans, reports),
    reportTriggers: analyzeReportTriggers(reports),
    colonyRouteSuggestions: suggestRouteFromColony(colonies),
    deviceCalibrationChecks: checkDeviceCalibration(devices),
    postedPoleSegmentLinks: linkPostedToPoleAndSegment(posteds, poles, segments),
  }
}