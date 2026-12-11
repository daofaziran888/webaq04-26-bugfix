# 双标签余量登记 / 路径规划 端到端复测

用系统 Chromium + 最小 Chrome DevTools Protocol 客户端（`cdp-client.mjs`，依赖前端已有的
`ws`），不开新依赖、不装驱动。所有标签都以 390 × 844 视口打开。

## 启动

```bash
# 终端 1：起前端（dev 或生产预览均可）
cd frontend
npm run dev                 # http://127.0.0.1:5173
# 或
npm run build && npm run preview -- --port 4173

# 终端 2：跑复测（node_modules 软链到 frontend/node_modules 即可解析 ws）
cd e2e
ln -sfn ../frontend/node_modules node_modules   # 已存在则跳过
E2E_BASE=http://127.0.0.1:5173 E2E_PORT=9225 node two-tab-margin.mjs
E2E_BASE=http://127.0.0.1:5173 E2E_PORT=9226 node reopen-todo.mjs
```

## 两个场景

- `two-tab-margin.mjs`：两个预先打开的余量登记标签分别确认北坡 60 米、东谷 70 米，
  断言两笔都落盘、互不覆盖、回执齐全；新标签打开路径规划后按区段分别可领用并显示实际
  盘留位置；办理板在文档顶端 900px 内；领用幂等；同盘留点两笔更正只保留一份有效结果。
- `reopen-todo.mjs`：规划标签先打开北坡待办，余量在另一标签确认后立即关闭登记页，
  原待办自动同步可领 60 米；领用受理、结果未显示就关页，按同一待办号重开能查到原领用、
  不再扣一次；东谷 70 米仍可独立领取。

`E2E_BASE` 指向被测站点，`E2E_PORT` 是本次 Chromium 的远程调试端口（多场景并行时需不同）。
