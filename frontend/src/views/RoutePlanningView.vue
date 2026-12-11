<template>
  <section class="page route-planning" data-testid="route-planning">
    <header class="page-head">
      <div>
        <h2>路径规划办理</h2>
        <p class="page-desc">
          按路径变更待办核对各盘留点的有效余量，分别领用可改线长度；同一待办重复打开只显示原领用，不会重复扣减。
        </p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="planning-refresh" type="button" @click="refresh">刷新待办</button>
      </div>
    </header>

    <!-- 文档顶端下方的办理区：900px 内即可核对可用余量并领用 -->
    <div class="planning-card" data-testid="planning-board">
      <form class="todo-bar" @submit.prevent="openTodo">
        <label class="filter-item">
          <span>路径待办号</span>
          <input
            v-model="todoNo"
            list="route-todo-options"
            data-testid="todo-input"
            placeholder="输入或选择路径变更待办号"
          />
          <datalist id="route-todo-options">
            <option v-for="todo in todos" :key="todo.routeNo" :value="todo.routeNo" />
          </datalist>
        </label>
        <button class="btn primary" data-testid="todo-query" type="submit">进入办理</button>
      </form>

      <p v-if="notice" class="planning-notice" data-testid="planning-notice">{{ notice }}</p>

      <div v-if="currentTodo" class="todo-head">
        <div>
          <strong>待办 {{ currentTodo.routeNo }}</strong>
          <span class="muted">区段 {{ currentTodo.segmentId || '未标注' }}</span>
        </div>
        <span
          class="badge"
          :class="currentTodo.claimed ? 'badge-done' : 'badge-open'"
          data-testid="todo-status"
        >
          {{ currentTodo.claimed ? '已受理领用' : '待领用' }}
        </span>
      </div>

      <!-- 已受理领用：页面关闭后重开同一待办，凭待办号找回原领用 -->
      <article v-if="currentTodo?.claim" class="claim-receipt" data-testid="existing-claim">
        <h3>原领用已受理</h3>
        <dl>
          <dt>待办号</dt><dd>{{ currentTodo.claim.routeNo }}</dd>
          <dt>已领长度</dt><dd data-testid="existing-claim-length">{{ currentTodo.claim.length }} 米</dd>
          <dt>领用回执</dt><dd>{{ currentTodo.claim.receipt }}</dd>
          <dt>受理时间</dt><dd>{{ currentTodo.claim.claimedAt }}</dd>
        </dl>
        <p class="page-desc">同一待办不会重复扣减余量；如需其他区段的余量，请在对应待办独立领取。</p>
      </article>

      <div class="table-scroll">
        <table class="data-table" data-testid="margin-table">
          <thead>
            <tr>
              <th>区段编号</th>
              <th>盘留位置</th>
              <th>登记长度(米)</th>
              <th>已领(米)</th>
              <th>可领用(米)</th>
              <th>确认回执</th>
              <th>领用操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="margin in currentTodo?.margins ?? []" :key="margin.marginId" :data-testid="`margin-row-${margin.marginId}`">
              <td>{{ currentTodo?.segmentId }}</td>
              <td :data-testid="`coil-${margin.marginId}`">{{ margin.coilLocation || '—' }}</td>
              <td>{{ margin.totalLength }}</td>
              <td>{{ margin.claimed }}</td>
              <td class="available-cell" :data-testid="`available-${margin.marginId}`">{{ margin.available }}</td>
              <td>{{ margin.receipt || '历史登记（无回执）' }}</td>
              <td>
                <form class="claim-form" @submit.prevent="submitClaim(margin.marginId)">
                  <input
                    v-model.number="claimLengths[margin.marginId]"
                    class="claim-input"
                    type="number"
                    min="1"
                    :max="margin.available"
                    :data-testid="`claim-input-${margin.marginId}`"
                    :disabled="currentTodo?.claimed"
                    :placeholder="`最多 ${margin.available}`"
                  />
                  <button
                    class="btn primary"
                    type="submit"
                    :data-testid="`claim-button-${margin.marginId}`"
                    :disabled="currentTodo?.claimed"
                  >
                    领用
                  </button>
                </form>
              </td>
            </tr>
            <tr v-if="currentTodo && !currentTodo.margins.length">
              <td colspan="7" class="empty-state">该区段暂无可领用的有效余量</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="table-scroll all-todos">
      <table class="data-table" data-testid="todo-table">
        <thead>
          <tr><th>待办号</th><th>区段编号</th><th>变更原因</th><th>状态</th><th>可领用余量笔数</th><th>可改线合计(米)</th></tr>
        </thead>
        <tbody>
          <tr v-for="todo in todos" :key="todo.routeNo" :data-testid="`todo-row-${todo.routeNo}`">
            <td>{{ todo.routeNo }}</td>
            <td>{{ todo.segmentId || '—' }}</td>
            <td>{{ todo.route['变更原因'] ?? '—' }}</td>
            <td>{{ todo.route.status }}</td>
            <td>{{ todo.margins.length }}</td>
            <td :data-testid="`reroute-${todo.routeNo}`">{{ todo.margins.reduce((sum, item) => sum + item.available, 0) }}</td>
          </tr>
          <tr v-if="!todos.length">
            <td colspan="6" class="empty-state">暂无路径变更待办</td>
          </tr>
        </tbody>
      </table>
    </div>

    <footer class="page-foot">
      <span>余量以余量台账中已确认且未撤回的盘留点为准；两处登记确认后按区段分别可领。</span>
      <span v-if="errorMessage" class="error-text" data-testid="planning-error">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'

import {
  claimMargin,
  getRouteTodo,
  listRouteTodos,
} from '@/api/local-service'
import { subscribeStore } from '@/data/local-store'
import type { RouteTodo } from '@/domain/route-planning'

const todos = ref<RouteTodo[]>([])
const activeTodo = ref<RouteTodo | undefined>()
const currentTodo = computed(() => activeTodo.value)
const todoNo = ref('')
const notice = ref('')
const errorMessage = ref('')
const claimLengths = reactive<Record<number, number>>({})

function refresh() {
  todos.value = listRouteTodos()
  if (todoNo.value) {
    activeTodo.value = getRouteTodo(todoNo.value.trim())
  }
}

function openTodo() {
  errorMessage.value = ''
  notice.value = ''
  const no = todoNo.value.trim()
  if (!no) {
    errorMessage.value = '请输入路径待办号'
    return
  }
  const todo = getRouteTodo(no)
  if (!todo) {
    activeTodo.value = undefined
    errorMessage.value = `没有找到待办号 ${no} 的路径变更`
    return
  }
  activeTodo.value = todo
  for (const margin of todo.margins) {
    if (claimLengths[margin.marginId] === undefined) {
      claimLengths[margin.marginId] = margin.available
    }
  }
}

async function submitClaim(marginId: number) {
  if (!activeTodo.value) return
  errorMessage.value = ''
  notice.value = ''
  const length = Number(claimLengths[marginId])
  const result = await claimMargin({
    routeNo: activeTodo.value.routeNo,
    marginId,
    length,
  })
  if (!result.ok) {
    errorMessage.value = result.message
    return
  }
  notice.value = result.message
  refresh()
}

let unsubscribe: (() => void) | null = null
onMounted(() => {
  refresh()
  // 余量登记页在别的标签确认后，本规划面板自动同步，无需手动重开。
  unsubscribe = subscribeStore(() => refresh())
})
onUnmounted(() => {
  unsubscribe?.()
})
</script>

<style scoped>
.planning-card {
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
  margin-bottom: 18px;
}
.todo-bar {
  display: flex;
  gap: 12px;
  align-items: flex-end;
  flex-wrap: wrap;
}
.todo-bar .filter-item {
  flex: 1 1 240px;
}
.todo-bar input {
  width: 100%;
  padding: 8px;
  border: 1px solid #9eafa4;
  border-radius: 6px;
  font: inherit;
}
.todo-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin: 14px 0 8px;
}
.todo-head .muted {
  color: var(--muted);
  margin-left: 10px;
  font-size: 13px;
}
.badge {
  border-radius: 999px;
  padding: 3px 12px;
  font-size: 12px;
}
.badge-done {
  background: #dce9cc;
  color: #163e32;
}
.badge-open {
  background: #eef2f7;
  color: #344e40;
}
.claim-receipt {
  border: 1px solid #c7d7c4;
  background: #f2f8ef;
  border-radius: 8px;
  padding: 12px 14px;
  margin: 10px 0;
}
.claim-receipt h3 {
  margin: 0 0 8px;
  font-size: 15px;
}
.claim-receipt dl {
  display: grid;
  grid-template-columns: 90px 1fr;
  gap: 4px 12px;
  margin: 0;
  font-size: 13px;
}
.claim-receipt dt {
  color: var(--muted);
}
.claim-receipt dd {
  margin: 0;
}
.claim-form {
  display: flex;
  gap: 6px;
  align-items: center;
}
.claim-input {
  width: 96px;
  padding: 6px 8px;
  border: 1px solid #9eafa4;
  border-radius: 6px;
}
.available-cell {
  font-weight: 700;
}
.planning-notice {
  color: #175849;
  background: #eef7ec;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 13px;
}
.all-todos {
  margin-top: 6px;
}
</style>
