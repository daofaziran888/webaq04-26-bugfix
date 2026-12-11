import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
const STORAGE_KEY = 'fiber-patrol-desk:entries'

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function readStorage(): Record<string, EntryRow[]> {
  const fallback = clone(SEED_ROWS)
  if (typeof window === 'undefined' || !window.localStorage) {
    return fallback
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, EntryRow[]>
    return { ...fallback, ...parsed }
  } catch {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fallback))
    return fallback
  }
}

// 缓存只作为读加速：任何标签页写入或收到 storage 事件后立即失效，
// 保证预先打开的标签页不会拿旧快照整包覆盖别人的登记。
let cache: Record<string, EntryRow[]> | null = null

type StoreListener = () => void
const listeners = new Set<StoreListener>()

function notifyListeners(): void {
  listeners.forEach((listener) => {
    try {
      listener()
    } catch {
      // 单个订阅者报错不影响其他页面刷新
    }
  })
}

let listenerBound = false
function bindStorageListener(): void {
  if (listenerBound || typeof window === 'undefined' || !window.addEventListener) return
  listenerBound = true
  // 其他标签页写入 localStorage 时，浏览器会派发 storage 事件。
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key && event.key !== STORAGE_KEY) return
    cache = null
    notifyListeners()
  })
}
bindStorageListener()

export function allRows(): Record<string, EntryRow[]> {
  if (cache === null) {
    cache = readStorage()
  }
  return cache
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

function persist(next: Record<string, EntryRow[]>): void {
  cache = next
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  }
  notifyListeners()
}

/**
 * 直接覆盖某个模块。始终以 localStorage 里的最新全量为基准合并，
 * 避免多标签页用页面打开时的旧快照把另一处已保存的登记冲掉。
 */
export function saveRows(key: string, rows: EntryRow[]): void {
  const fresh = readStorage()
  persist({ ...fresh, [key]: rows })
}

/**
 * 读-改-写事务：同标签页内串行执行，事务内重新读取 localStorage 最新内容，
 * 两个标签页（或同页两个并发动作）先后保存时都会在对方结果上叠加，互不覆盖。
 */
export function updateRows<T>(
  key: string,
  updater: (rows: EntryRow[]) => { rows: EntryRow[]; result: T },
): Promise<T> {
  const task = writeQueue.then(() => {
    const fresh = readStorage()
    // 先把缓存对齐到最新快照，保证事务内嵌套的 listRows（如 hold 校验）读到的也是最新值。
    cache = fresh
    const { rows, result } = updater(fresh[key] ?? [])
    persist({ ...fresh, [key]: rows })
    return result
  })
  // 一次失败不能卡住后续登记
  writeQueue = task.then(
    () => undefined,
    () => undefined,
  )
  return task
}

let writeQueue: Promise<unknown> = Promise.resolve()

/** 订阅数据变化（含其他标签页的写入），返回取消订阅函数。 */
export function subscribeStore(listener: StoreListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function resetRows(key: string): EntryRow[] {
  const rows = clone(SEED_ROWS[key] ?? [])
  saveRows(key, rows)
  return rows
}

export function storageKey(): string {
  return STORAGE_KEY
}
