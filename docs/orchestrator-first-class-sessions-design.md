# Happy Next 委派任务升级为一等公民（First-Class Session）改造设计稿

> **目标**：将 Orchestrator 的 AI 委派任务，从当前一次性黑盒进程（`orchestrator-oneshot`）演进为**真正的 Happy Session**，在不破坏端到端加密（E2E）和老版本 CLI 兼容性的前提下，原生打通权限审批、实时过程、手机/手表推送、中途插话、Worktree 隔离以及未来的“自动打回”能力。

---

## 1. 现状与核心思路

Happy Next 底层其实已经准备好了两个关键前提：
1. **数据库关联已预留**：[`packages/happy-server/prisma/schema.prisma`](../packages/happy-server/prisma/schema.prisma#L242-L250) 中 `OrchestratorExecution` 已经存在 `workerSessionId` 及 `workerSession` 外键，当前尚未在执行链路启用。
2. **定时任务已验证整套模式**：[`packages/happy-cli/src/daemon/scheduledTaskExecutor.ts`](../packages/happy-cli/src/daemon/scheduledTaskExecutor.ts#L356-L438) 与 [`packages/happy-cli/src/api/apiSession.ts`](../packages/happy-cli/src/api/apiSession.ts#L284-L299) 已经跑通了「Daemon 建 worktree → 写 `0600` bootstrap 文件 → `spawnSession` 拉起真会话 → `hideFromMainList` 隐藏 → 回合结束加密上报结果 → 活会话直接走 RPC 追问」的全流程。

### 核心设计原则
* **复用，不造轮子**：AI 委派任务直接复用 `scheduledTaskExecutor` 的 `spawnSession + bootstrap + followup RPC` 架构；`shell` / `transfer` 任务维持原有轻量执行器不变。
* **保持 E2E 加密铁律**：提示词、标题、工作目录、执行结果及 Session metadata 继续全部客户端加密，服务端仅见调度所需的明文 ID 与状态。
* **双轨兼容、平滑灰度**：通过 Daemon RPC 能力探测自动路由——新版本 CLI 走 Session 模式，旧版本 CLI 自动回退 `runOneShot`。

---

## 2. 端到端生命周期与架构图

```mermaid
sequenceDiagram
    participant C as 主会话 (Controller)
    participant S as happy-server (Scheduler)
    participant D as happy-cli Daemon
    participant W as Worker Happy Session
    participant A as happy-app / Watch

    C->>S: orchestrator_submit (加密信封)
    S->>S: 检查机器是否注册 orchestrator-session-dispatch
    alt 新版 Daemon (Session 模式)
        S->>D: RPC orchestrator-session-dispatch
        D->>D: 解密信封 + 可选 createWorktree + 写 bootstrap 文件
        D->>W: spawnSession (hideFromMainList=true, permissionMode)
        D-->>S: POST /executions/:id/start (带 workerSessionId, pid)
        W->>W: apiSession 读取 bootstrap 并派发首条 prompt
        opt 遇到高危操作且非 bypass
            W-->>A: 推送权限审批 (首页自动浮出 + 手表/手机可批)
            A-->>W: 用户批准/拒绝
        end
        W->>S: 回合结束 (idle) → 加密 sealedResult → POST /executions/:id/finish
        S-->>C: 写入回调账本 + 唤醒主会话 (<orchestrator-callback>)
        Note over W: 保持热待命 N 分钟 (默认 10m)<br/>有追问/打回零冷启；超期自动退出释放内存
    else 旧版 Daemon (兼容回退)
        S->>D: RPC orchestrator-sealed-dispatch (原 runOneShot)
    end
```

### 追问 / 自动打回（`executionType: 'resume'`）双路径
当主会话调用 `orchestrator_send_message`（或未来自动打回）继续一个已完成任务时：
1. **路径 A（热会话直达，0 秒冷启）**：`happy-server` 检查该 `workerSessionId` 是否在线并注册了 `${workerSessionId}:orchestrator-task-followup` RPC → 直接将加密的 `resumeMessage` 注入活着的 Worker Session。
2. **路径 B（冷会话自动唤醒）**：若 Worker Session 已休眠退出 → 回退到目标机器 Daemon 的 `orchestrator-session-dispatch`（携带 `executionType: 'resume'` 和 `workerSessionId`）→ Daemon 通过 `readSessionBinding(workerSessionId)` 找回原 worktree 目录与原生 `resumeSessionId` → 原地拉起会话继续工作。

---

## 3. 分包详细改动清单

### 3.1 `packages/happy-wire`（共享协议与类型）

> 修改后务必在 `packages/happy-wire` 运行 `yarn build`。

| 文件 | 改动内容 |
|---|---|
| 新增 `src/orchestratorSession.ts`（并在 `src/index.ts` 导出） | 定义 `SessionOrchestratorTaskMetadata`（与 `SessionScheduledTaskMetadata` 风格对齐）：`{ runId, taskId, executionId, parentSessionId?, taskTitle?, hideFromMainList?, executionMode?: 'session' }`。 |
| `src/scheduledTasks.ts` 或通用 metadata schema | 确认客户端 `SessionMetadata` 可携带可选的 `orchestratorTask` 字段。 |

---

### 3.2 `packages/happy-cli`（核心执行与生命周期）

| 文件 | 改动内容 |
|---|---|
| [`src/orchestrator/seal.ts`](../packages/happy-cli/src/orchestrator/seal.ts#L38-L41) | 扩展 `OrchestratorTaskEnvelope`（`kind: 'task'`）可选字段：`permissionMode?: string`、`useWorktree?: boolean`、`hideFromMainList?: boolean`、`keepAliveSec?: number`（不填则保持默认兼容）。 |
| [`src/orchestrator/mcpToolSchemas.ts`](../packages/happy-cli/src/orchestrator/mcpToolSchemas.ts) | `orchestrator_submit` 的 task 参数新增可选：`useWorktree`（boolean）、`permissionMode`（enum，默认沿用无交互安全模式或由调用方指定）、`hideFromMainList`（默认 `true`）。 |
| 新增 `src/orchestrator/bootstrap.ts` | 参照 [`src/scheduledTasks/bootstrap.ts`](../packages/happy-cli/src/scheduledTasks/bootstrap.ts)，通过 `HAPPY_ORCHESTRATOR_BOOTSTRAP` 环境变量传递 `0600` 一次性 JSON 文件，提供 `writeOrchestratorBootstrap`、`readOrchestratorBootstrap`、`getOrchestratorTaskInitialMetadata`。 |
| 新增 `src/daemon/orchestratorSessionExecutor.ts` | 参照 [`src/daemon/scheduledTaskExecutor.ts`](../packages/happy-cli/src/daemon/scheduledTaskExecutor.ts) 实现：<br>1. `dispatch(payload)`：解密信封 → 防重入（`dispatchToken`）→ 可选 `createWorktree`（或 `resume` 时查 `readSessionBinding` 复用原 worktree）→ 写 bootstrap → `deps.spawnSession()` → 立即上报 `start`（含 `workerSessionId`）→ 挂本地 timeout watchdog。<br>2. `cancel(payload)`：停止对应 execution（向会话发 abort 或 `stopSession`）并上报 `cancelled`。<br>3. `stopAll()`：Daemon 关闭时清理跟踪状态（不误杀已被用户接管的独立会话）。 |
| [`src/daemon/run.ts`](../packages/happy-cli/src/daemon/run.ts#L1198-L1204) | 注册新 RPC：`orchestrator-session-dispatch` 与 `orchestrator-session-cancel`；原有 `orchestrator-sealed-dispatch` 保留不动以兼容旧任务或显式 oneshot。 |
| [`src/api/apiSession.ts`](../packages/happy-cli/src/api/apiSession.ts#L284-L300) | 1. 构造时读取 `readOrchestratorBootstrap()`，自动派发首条 prompt。<br>2. 注册 session 级 RPC `orchestrator-task-followup`（与 `scheduled-task-followup` 同构），支持热会话零冷启续跑。<br>3. 在回合结束（turn idle）钩子里：用 `orchestratorKey` 封装最后文本为 `OrchestratorSealedResult`，调用 `POST /v1/orchestrator/executions/:id/finish`（带重试）。<br>4. 启动**空闲休眠定时器（Idle Hibernate）**：上报完成后若 `keepAliveSec`（默认 600s）内无新消息、无待处理权限、无活跃前端查看，自动优雅退出进程释放内存。 |
| [`src/claude/runClaude.ts`](../packages/happy-cli/src/claude/runClaude.ts#L198) & [`src/utils/createSessionMetadata.ts`](../packages/happy-cli/src/utils/createSessionMetadata.ts#L167) | 合并 `...getOrchestratorTaskInitialMetadata()`，让 6 个 Agent 均自动写入 `metadata.orchestratorTask`。 |

---

### 3.3 `packages/happy-server`（调度路由与状态同步）

> **数据库无需破坏性迁移**：`OrchestratorExecution.workerSessionId` 在 [`schema.prisma`](../packages/happy-server/prisma/schema.prisma#L248-L249) 中已存在。

| 文件 | 改动内容 |
|---|---|
| [`sources/app/orchestrator/scheduler.ts`](../packages/happy-server/sources/app/orchestrator/scheduler.ts#L32-L73) | 1. 派发 `initial` 任务时：若目标机器已注册 `${machineId}:orchestrator-session-dispatch`，走 Session 模式；否则自动回退 `orchestrator-sealed-dispatch`。<br>2. 派发 `resume` 任务时：先查 `workerSessionId` 是否在线并注册了 `orchestrator-task-followup` RPC（热直达）；若不在线，回退调用 `${machineId}:orchestrator-session-dispatch`（冷唤醒）；若历史任务没有 `workerSessionId`，走原 `childSessionId` oneshot 路径。<br>3. 取消任务时：优先尝试 `orchestrator-session-cancel`，再回退 `orchestrator-cancel`。 |
| [`sources/app/api/routes/orchestratorRoutes.ts`](../packages/happy-server/sources/app/api/routes/orchestratorRoutes.ts) | 1. `/executions/:id/start` 与 `/executions/:id/finish` 请求体增加可选 `workerSessionId` 并校验归属同一 `accountId`，落库到 `OrchestratorExecution.workerSessionId`。<br>2. `send_message` 路由放宽条件：允许依据 `sourceExecution.workerSessionId || sourceExecution.childSessionId` 发起续跑，并在新建的 `resume` execution 上继承 `workerSessionId`。<br>3. Run / Task 详情响应透出 `workerSessionId`（供 App 直接跳转）。<br>4. `/machines/reconcile` 对账逻辑适配：若 execution 关联的 `workerSessionId` 当前仍有活跃 `session-scoped` WebSocket 连接，则**不将其误判为死亡**。 |
| `sources/app/api/routes/orchestratorRoutes.ts` (`get_context`) | 在机器能力信息中附带 `sessionDispatchReady: boolean`（便于调试和灰度观测）。 |

---

### 3.4 `packages/happy-app`（列表防刷屏与无缝跳转）

| 文件 | 改动内容 |
|---|---|
| [`sources/utils/scheduledSessionVisibility.ts`](../packages/happy-app/sources/utils/scheduledSessionVisibility.ts) | 泛化为 `shouldHideManagedSessionFromMainList(session)`（或同时检查 `metadata.scheduledTask?.hideFromMainList` 与 `metadata.orchestratorTask?.hideFromMainList`）：<br>• **空闲时**：主会话列表默认隐藏，绝不刷屏。<br>• **需要人介入时（`agentState.requests` 非空）或正在运行且用户手动展开时**：自动浮到主列表顶部，触发推送/Watch 审批。 |
| [`sources/hooks/useVisibleSessionListViewData.ts`](../packages/happy-app/sources/hooks/useVisibleSessionListViewData.ts) | 使用上述统一可见性判断；并在主会话下可选展示“折叠的子任务计数角标”（如 `2 个后台任务进行中`）。 |
| [`sources/app/(app)/orchestrator/[runId].tsx`](../packages/happy-app/sources/app/(app)/orchestrator/[runId].tsx) & 任务详情页 | 1. 若任务已有 `workerSessionId`，任务卡片直接提供 **「打开实时会话」** 按钮（`router.push(\`/session/\${task.workerSessionId}\`)`），支持看完整过程、Git diff、审批权限、直接插话接管。<br>2. 任务状态徽章补充识别 **「等待你审批」**（读取 `workerSessionId` 对应的 `agentState.requests`），点击一键直达审批。 |

---

## 4. 关键边界情况与兜底策略

| 边界场景 | 风险 | 应对方案 |
|---|---|---|
| **1. 多开真 Session 的内存占用** | 并行 5~10 个委派任务常驻进程，长期不退会吃光本机内存 | **热待命 + 自动休眠**：任务汇报完成后保留热进程 `10 分钟`（默认可配），方便大管家立刻追问或自动打回；若期间无新消息且无人打开查看，CLI 自动退出释放内存。下次续跑通过 `sessionBinding` 自动冷唤醒，对用户和主 AI 无感。 |
| **2. 权限等待导致的超时误杀** | 子任务卡在权限弹窗等用户审批（比如用户正在开会 20 分钟后才看手机），如果 watchdog 一直计时会被误杀成 `timeout` | 当 `agentState.requests` 非空进入等待审批状态时，**本地 watchdog 暂停计时**（或单独给审批等待设更长上限，如 2 小时），用户审批通过后恢复执行计时；同时立即通过现有推送发给手机/Watch。 |
| **3. 上报完成 vs 超时/取消的竞态** | 超时定时器触发的瞬间，Session 刚好完成并上报 `succeeded` | 服务端 `/executions/:id/finish` 保持**终态幂等锁**（仅当 `status in ['dispatching', 'running']` 时允许写入终态），谁先到谁生效；`apiSession` 与 `daemon` 两侧均维护 `settled` 标志防重复上报。 |
| **4. Daemon 重启或网络闪断** | Daemon 重启后内存里的 `activeRuns` 清空，但 detached 的 Worker Session 进程其实还在干活 | Worker Session 自身持有独立的 `session-scoped` 长连接和 `dispatchToken`，会继续完成并由 `apiSession` 自行调用 `/finish`；Daemon 重连对账（`reconcile`）时，服务端先查 `workerSessionId` 是否在线，在线则**跳过失败标记**。 |
| **5. 用户中途手动接管插话** | 用户从 App 点进子会话并手动发消息或点“停止” | 正常复用 Happy Next 的 `pendingMessage` 队列与 `steer-in`；若用户主动点「停止」，`apiSession` 检测到当前 orchestrator 回合被中断则上报 `cancelled`（附带 `USER_ABORTED`），后续该会话退化为普通交互会话由用户掌控。 |
| **6. Worktree 清理时机** | 委派任务建了独立 worktree，跑完如果立刻删掉，代码改动就丢了 | **绝不在任务完成时自动删 worktree**；将 `worktreePath` 与 `branchName` 写入 `sealedResult` 和 `Session.metadata`，交由主会话合并/提 PR 或用户后续手动清理（与定时任务现有策略一致）。 |

---

## 5. 推荐实施顺序（最小风险切分）

1. **PR 1（协议 + 服务端底座）**：`happy-wire` 新增 `SessionOrchestratorTaskMetadata` + `happy-server` 打通 `workerSessionId` 上报/透出与 `orchestrator-session-dispatch` / `orchestrator-task-followup` 双路路由（对现有 `runOneShot` 零影响）。
2. **PR 2（CLI 执行器 + 休眠机制）**：`happy-cli` 新增 `orchestrator/bootstrap.ts`、`orchestratorSessionExecutor.ts`，接入 `apiSession.ts` 的启动/汇报/续跑/空闲休眠与 `run.ts` RPC 注册。
3. **PR 3（App 体验收口）**：`happy-app` 复用隐藏规则防刷屏、在编排卡片显示「等待审批」与「进入实时会话」入口。

---

## 6. 开工前待确认的 3 个产品默认值

1. **委派任务默认权限模式**
   * **A（推荐）**：继续默认沿用无人值守放行模式，但开放 `permissionMode` 参数给调用方按需收紧（等后续接入“AI 权限代审”后再切默认 `auto`）。
   * **B**：默认改为 `default`（高危命令都推到手机/手表审批）。
2. **是否默认开启独立副本（`useWorktree`）**
   * **A（推荐）**：默认 `false`（按需开启，由主 AI 在并行改代码时传 `useWorktree: true`）。
   * **B**：只要目标是 Git 仓库就默认开启 `useWorktree: true`。
3. **子会话跑完后的内存休眠策略**
   * **A（推荐）**：热待命 **10 分钟**，超期无人查看自动退出释放内存，下次追问时再自动冷唤醒。
   * **B**：上报完成后立刻退出释放内存。
