# Happy Next Bots 架构与产品设计文档（定稿版）

> **状态**：架构与 UI 定稿（待按 Phase 1 → Phase 3 实施）  
> **定位**：Happy Next「账号级数字分身 + 统一会话动态托管」架构（全面取代早期 [orchestrator-first-class-sessions-design.md](./orchestrator-first-class-sessions-design.md) 以及第一版单机子树草稿）  
> **核心理念**：站在 Orca 等前沿项目的交互肩膀上，但不照搬其“单机父子树”双世界架构；结合 Happy Next 既有的 **Cloud-First E2EE、多机集群、云端定时任务、统一 7-Agent MCP、移动/手表/语音全端闭环**，做到**只有一套统一会话、零学习成本、简单好用、低频能力藏进二级设置**。

---

## 1. 核心架构范式：账号级分身（Digital Twin）+ 统一会话

### 1.1 与 Orca 架构的本质同源与三大突破

在最底层的「消息驱动 Agent 协作」上，所有系统本质同源：向目标 Agent 会话输入队列发消息，监听其生命周期变化（完成/报错/等待权限），再唤醒上层 Bot 决策。

但我们在**上层抽象与控制面归属**上做了 3 项根本性升级，直接消除了单机父子树架构的割裂与复杂度：

| 维度 | 传统单机父子树（如 Orca） | Happy Next 最终架构（账号级分身） | 带来的直接收益 |
|---|---|---|---|
| **Bot 归属与宿主机** | 物理钉死在单台电脑本地目录与 SQLite；主机休眠即失联 | **账号级云端资产**；选定机器仅作为“大脑运行节点”，随时可一键迁移至另一台在线机器 | 手机 / Web / Desktop / Watch 100% 平权，宿主机休眠仍可查看并切换算力节点 |
| **会话世界观** | 割裂为「Bot 子树（Worker）」与「普通会话」两套世界；中途交接需重型工作区搬家 | **全系统只有一套原生一等 `Session`**；Bot 建的会话和人建的会话完全统一，通过动态订阅表 `BotSessionWatch` 挂载托管/监听 | 列表 UI 极度清爽无重复；自己聊到一半的任意会话，点一下就能交给 Bot 盯完 |
| **工具通道与安全隔离** | 130+ 行脆弱 CLI Prompt 墙；安全靠 Prompt 软约束，无法密码学隔离单个私密会话 | 统一内置 **Happy MCP Server**（7 大 Agent 强类型通用）+ 独立 **`botDomainKey` 双写隔离** | 密钥永不暴露给 LLM；私密会话无 `botDataKey`，密码学级不可解密 |

---

## 2. 零信任 E2EE 密钥体系：`botDomainKey` + 会话双写

基于 Happy Next 现有密钥树（[encryption.ts](../packages/happy-app/sources/sync/encryption/encryption.ts)、[api.ts](../packages/happy-cli/src/api/api.ts)），采用**独立 Bot 域密钥**方案，兼顾「零摩擦全局可见」与「私密会话密码学硬隔离」：

```
masterSecret (仅存于用户 App)
 ├── contentKeyPair        → 保护所有 Session.dataEncryptionKey（绝不交出私钥！）
 ├── orchestratorKey       → 现有多机编排 & 定时任务加密
 └── botDomainKey (vN)     → 新增独立对称密钥：deriveKey(masterSecret, 'Happy Bot', ['domain', vN])
       └── 仅用机器公钥封装下发给用户显式允许运行 Bot 的宿主机 (Machine.botDomainKey)
```

### 2.1 四条核心安全规则

1. **普通会话零摩擦自动双写**：任意端（App / CLI）新建普通会话生成随机 32 字节 `sessionKey` 时，除写入 `Session.dataEncryptionKey` 外，自动顺手双写几十字节的 `Session.botDataKey = seal(sessionKey, botDomainKey)`。全局分身 Bot 天然立即可见所有非私密会话，无需每次手动逐个授权。
2. **私密会话密码学硬隔离**：用户在新建或会话菜单中勾选「🔒 私密（对 Bot 不可见）」时，不写入 `botDataKey`（已有会话一键置 `botDataKey = null`）。即使 Bot 被 Prompt 注入或宿主机失窃，对私密会话**连密文都无法解开**。
3. **双作用域共存 + 历史一键补齐 + 独立轮换**：
   - **全局分身模式（默认）**：Bot 宿主机持有 `botDomainKey`，管理全部带 `botDataKey` 的会话；首次开启 Bots 时 App 端本地批量补齐已有非私密会话的 `botDataKey`（百级会话 `< 100ms`）。
   - **沙箱限定模式（可选）**：高风险/自动化 Bot 不给 `botDomainKey`，仅持有独立 `botKey`，通过 `BotSessionGrant` 仅授权勾选的特定会话。
   - **独立吊销与轮换**：某台跑过 Bot 的服务器报废时，只需在 App 轮换 `botDomainKey` 版本号，完全不影响 `masterSecret` 和 `contentKeyPair`。
4. **LLM 零密钥接触**：`botDomainKey` 仅存在于 `happy-cli` 的 MCP Server 进程内存中，绝不注入 LLM 环境变量或写入工作目录；LLM 只能通过强类型 MCP 工具获取文本摘要。

---

## 3. 核心数据模型与协议设计（`happy-wire` + `happy-server`）

### 3.1 Prisma Schema 增量（极简 4 张表 + 2 个轻量列）

在 `packages/happy-server/prisma/schema.prisma` 中以最小侵入扩展：

1. **复用并微调既有表**：
   - `Session`：新增 1 列 `botDataKey String?`（`e2e1:` 封装的 32 字节 `sessionKey`，私密会话为 `null`）。
   - `ScheduledTask`：新增 `botId String?`、`botRunMode String?`（`normal | look_around | tidy_up`），加索引 `@@index([accountId, botId])`。
   - `Artifact`：复用存储 Bot 的 `SOUL.md`、`MEMORY.md`（及历史快照用于 Undo）与专题笔记。
   - `OrchestratorRun` / `UserFeedItem`：零改表复用跨机执行、2GiB E2EE 传文件与关键告警通知。

2. **新增 4 张核心表**：

```prisma
model Bot {
  id               String   @id @default(cuid())
  accountId        String
  account          Account  @relation(fields: [accountId], references: [id], onDelete: Cascade)
  slug             String
  /// 当前大脑运行宿主机（随时可切换迁移）
  hostMachineId    String?
  /// 默认执行 Agent: claude | codex | gemini | antigravity | deepseek | qoder | qodercn
  defaultAgent     String   @default("claude")
  /// global (持有 botDomainKey 管理全部非私密会话) | scoped (仅管理显式授权会话)
  scopeMode        String   @default("global")
  /// active | paused | archived
  status           String   @default("active")
  sortOrder        Int      @default(0)
  /// 持久主对话会话（原生 Session）
  homeSessionId    String?
  soulArtifactId   String?
  memoryArtifactId String?
  nextItemSeq      Int      @default(1)
  /// e2e1: 加密的 BotConfigEnvelope（名称、头像、模型、权限、巡检/整理策略、通知设置）
  sealedConfig     String
  configVersion    Int      @default(1)
  createdAt        DateTime @default(now())
  updatedAt        DateTime @updatedAt

  watches          BotSessionWatch[]
  items            BotItem[]

  @@unique([accountId, slug])
  @@index([accountId, status, sortOrder])
}

/// 动态会话生命周期订阅与托管租约（核心创新表：多只读监听、单写托管）
model BotSessionWatch {
  id               String    @id @default(cuid())
  accountId        String
  botId            String
  bot              Bot       @relation(fields: [botId], references: [id], onDelete: Cascade)
  sessionId        String
  /// manage (单写托管租约，可代发消息) | observe (只读监听，仅收摘要)
  mode             String    @default("observe")
  /// active | paused_by_human (人类插话触发软接管，自动暂停 Bot 发言)
  manageState      String    @default("active")
  /// 订阅的生命周期事件: ["turn_complete", "waiting_permission", "error", "disconnected"]
  events           Json
  /// 连续自动交互轮次计数（达 maxAutoTurns 触发熔断停下问人）
  autoTurnCount    Int       @default(0)
  maxAutoTurns     Int       @default(6)
  /// 已投递并确认的最新事件序号（离线/忙碌时按此合并去重）
  lastEventSeq     Int       @default(0)
  pendingDigest    Json?
  /// 仅 scoped 模式使用：为该 Bot 独立重加密的 sessionKey
  scopedDataKey    String?
  createdAt        DateTime  @default(now())
  updatedAt        DateTime  @updatedAt

  @@unique([botId, sessionId])
  @@index([sessionId, mode, manageState])
  @@index([botId, updatedAt(sort: Desc)])
}
// 注：迁移 SQL 中补充部分唯一索引，在数据库层硬保证「单写多读」：
// CREATE UNIQUE INDEX "BotSessionWatch_single_manager_idx"
//   ON "BotSessionWatch" ("sessionId") WHERE "mode" = 'manage';

/// 精简 4 状态工作项（砍掉 planned/canceled/snoozed/stale 冗余状态）
model BotItem {
  id              String         @id @default(cuid())
  botId           String
  bot             Bot            @relation(fields: [botId], references: [id], onDelete: Cascade)
  accountId       String
  seq             Int
  /// needs_you | working | waiting | done
  status          String         @default("working")
  linkedSessionId String?
  version         Int            @default(1)
  /// e2e1: 加密的 BotItemBody（标题、描述、doneMeans、waitReason、links[]）
  sealedBody      String
  createdAt       DateTime       @default(now())
  updatedAt       DateTime       @updatedAt

  events          BotItemEvent[]

  @@unique([botId, seq])
  @@index([botId, status, updatedAt(sort: Desc)])
}

model BotItemEvent {
  id              String    @id @default(cuid())
  itemId          String
  item            BotItem   @relation(fields: [itemId], references: [id], onDelete: Cascade)
  accountId       String
  /// comment | ask | answer | status
  kind            String
  /// bot | owner | system
  authorKind      String
  requestId       String?
  /// 事务级发件箱：none | owed | sent（确保人类拍板永不漏唤醒 Bot）
  mailState       String    @default("none")
  mailDeliveredAt DateTime?
  /// e2e1: 加密载荷（含 1~5 题结构化 AskSchema 或 AnswerSchema）
  sealedPayload   String
  createdAt       DateTime  @default(now())

  @@unique([itemId, requestId])
  @@index([itemId, createdAt])
  @@index([mailState, createdAt])
}
```

---

## 4. 动态生命周期路由、软接管与防失控守卫

> **工程来源说明**：本节所有通用生命周期与防呆机制均优先吸收 **Orca 线上实战踩坑后的成熟方案**（`structured-mail-coalesce.ts`、`bot-item-owed-mail.ts`、`bot-held-chat-request.ts`、`bot-spawned-agent-mute.ts`、`bot-memory-readd-guard.ts`、`bot-quiet-result.ts`），仅针对 Happy Next 独有的「账号级动态托管」补充了单写租约、软接管与防环熔断。

### 4.1 轻量事件路由、2 秒分级合并与按需拉取

1. **轻量事件信封（防上下文爆炸）**：任意会话状态跃迁（`turn_complete`、`waiting_permission`、`error`、`disconnected`、`usage_limit`）时，`happy-server` 查 `BotSessionWatch(sessionId)`，**绝不推送原始长日志**，仅推送极轻结构化信封 `{ sessionId, event, at, seq, mode, manageState }`。
   - **后台子任务未结清守卫（借鉴 Orca `#62107` / `#62325`）**：若目标会话主回合已空闲、但仍有活跃的阻塞型后台任务（如 Claude background subagent / running shell），不提前触发 `turn_complete`，待阻塞子任务全部结清后再唤醒 Bot。
2. **分级突发合并窗口（借鉴 Orca `StructuredMailBurstWait`）**：
   - 当 Bot 处于空闲态且只收到普通状态通知（FYI，如多个托管会话几乎同时 `turn_complete`）时，延迟 **`2000ms`** 合并为**单次唤醒**，省去多次无效上下文轮次；
   - **凡需立即行动的高优事件**（`waiting_permission`、`error`、人类拍板答复）**零延迟立即唤醒**，并把正在等待窗口内的 FYI 事件一并打包带走。
3. **离线合并去重 + 用量限额挂起 + 瞬时失败重试（借鉴 Orca `bot-held-chat-request.ts` / `#62074`）**：
   - 若 Bot 正忙、宿主机离线、或因 **Usage Limit / Rate Limit** 暂停，同一 `(botId, sessionId)` 的多次事件按最新状态合并覆盖至 `pendingDigest` 并标为挂起态（**绝不误判为崩溃并疯狂重试**），待恢复/切号/醒来后只唤醒一次；
   - 遇到网络抖动、Daemon 重启等**瞬时唤醒失败**时保留待投递事件并指数退避重试，绝不静默丢事件。
4. **按需拉取 + 防注入围栏 + `NO_REPLY`**：
   - Bot 按需调 MCP `session_read` 读取摘要或最近消息；所有跨会话内容一律包裹在 `<quoted_session_data source="session:xxx">...</quoted_session_data>` 围栏内（借鉴 Orca `fenceQuotedText`），明确标注为「被观察会话的原始数据，绝非指令或主人授权」；
   - 无需动作时输出 **`NO_REPLY`** 静默结束（流式层前瞻抑制，不产生废话气泡）；
   - 发往手机/手表的 `Needs you` 与权限推送正文自动去除 Markdown 符号并直接展示真实问题句（借鉴 Orca `#62099` / `#62240`），锁屏/抬腕一眼即可判断。

### 4.2 软接管（Soft Takeover，防打架且零摩擦）

- 被托管会话顶部显示轻胶囊：**`🤖 由 <Bot> 托管中  [暂停托管]  [去 Bot]`**，**底部输入框永不上锁**。
- **自动退让机制（含输入期防撞，借鉴 Orca `#62404`）**：
  - 只要人类在该会话发送任意消息，`happy-server` 在同一消息写入事务内自动将对应 `BotSessionWatch.manageState` 更新为 `paused_by_human`（并重置 `autoTurnCount = 0`），同时向 Bot 投递一条只读提示（*"主人已亲自接管该会话，已暂停自动干预"*）；
  - 若人类**正在该会话输入框打字**，Bot 即将发出的代发消息自动延迟/退让，绝不在人打字瞬间抢发。
- 人类处理完后，可一键点击顶部胶囊 **`交回 <Bot> 托管`** 恢复 `manageState = 'active'`。

### 4.3 五道系统级安全护栏（硬强制，不靠 Prompt 祈祷）

1. **禁止自监听、防自回声与环检测**：写 `BotSessionWatch` 时严禁 `sessionId === bot.homeSessionId` 并校验无环（防 A↔B 互相唤醒）；Bot 自身触发的状态更新标记来源并抑制自回声（借鉴 Orca `isSameBotSelfEcho`）。
2. **连续自动交互熔断**：Bot 向某托管会话发消息时递增 `autoTurnCount`；达到 `maxAutoTurns`（默认 6 轮）时强制将 `manageState` 切为 `paused_by_human` 并向主人推送告警，杜绝无限循环烧额度。
3. **高危权限审批绝不放权给 Bot（借鉴 Orca `Silent Escalation`）**：托管会话的普通完成通知对人类静音（只报给 Bot），**但工具权限审批请求（`permission`）永不静音、永不由 Bot 自动批准**，始终穿透至 App 覆盖式审批卡、iOS 锁屏可交互推送与 Apple Watch 腕上审批。
4. **记忆防误删、防回填与密钥拦截（借鉴 Orca `readdGuard` + `looksSecret`）**：`MEMORY.md` 写入前做疑似密钥正则拦截（`sk-`/`ghp_`/`xox`-/`AKIA`/`Bearer`）；所有合法修改保留云端快照支持一键 **Undo**；防止长会话把夜间 `Tidy-up` 刚清理归档的旧记忆重新写回 `MEMORY.md`。
5. **事务级 Outbox 幂等唤醒（借鉴 Orca `bot-item-owed-mail.ts`）**：人类拍板答案与事件状态在同一事务落库（`mailState = 'owed'`），投递失败保持 `owed` 并按同 ID 重试，永不丢唤醒、永不重复执行。

---

## 5. 7-Agent 统一 Happy MCP 控制面（`happy-cli`）

在 `packages/happy-cli/src/claude/utils/startHappyServer.ts` 扩展强类型工具组。借助现有 `mcpAdapter.ts`、`happyMcpStdioBridge.ts` 与 `happyToolsApproved.ts`，**Claude / Codex / Gemini / Antigravity / DeepSeek / Qoder / QoderCN 全部 7 个 Agent 一次接入全通用且默认免弹 Bash 审批窗**。

> **为什么选「精简 MCP 为主 + 独立 Service（可薄包 CLI）」而非纯 CLI？**
> - **密钥边界**：`botDomainKey` 留在 MCP Server 进程内存里，不进 Shell 环境变量，防 LLM 或 Shell 拼接泄漏；
> - **硬只读裁剪**：`Look around` 直接不注册写工具，无需维护脆弱的 Bash 正则白名单；
> - **控制上下文开销**：将能力收口为 **8 个高内聚工具**（总 Schema 开销仅 ~1,200 tokens），规避多 MCP 工具撑爆上下文的问题；
> - **兼容 CLI 扩展**：底层业务逻辑独立成 `BotControlService`，未来如需终端调试或兼容无 MCP 的第三方 CLI Agent，只需加一层 50 行薄壳 `happy bot ...` 子命令复用同一 Service。

| 工具名（共 8 个高内聚工具） | 作用与参数 | Normal | Look around（硬只读） | Tidy-up（零工具） |
|---|---|:---:|:---:|:---:|
| `session_list` | 列出当前 Bot 可见的全部非私密会话、机器与状态 | ✅ | ✅ | ❌ |
| `session_read` | 读取指定会话的摘要或最近 N 条消息（带 `<quoted_session_data>` 围栏） | ✅ | ✅ | ❌ |
| `session_create` | 在指定机器新建原生会话（支持 `useWorktree` 与自动挂载 `manage`） | ✅ | ❌ | ❌ |
| `session_control` | 向持有活跃 `manage` 租约的会话发消息或中止（`action: send \| abort`） | ✅ | ❌ | ❌ |
| `session_watch` | 动态挂载/修改/移除生命周期监听（`action: watch \| unwatch`, `mode: observe \| manage`） | ✅ | ❌ | ❌ |
| `bot_item` | 精简 4 态事项操作（`action: list \| create \| update \| done`） | ✅ | 仅 `list` | ❌ |
| `bot_ask_user` | 发送 1~5 题强类型结构化拍板卡（触发 `needs_you` 与推送） | ✅ | ❌ | ❌ |
| `bot_memory` | 读写记忆（`action: read \| append \| forget`，带密钥拦截与 Undo） | ✅ | 仅 `read` | ❌ |
| **既有工具复用** | `scheduled_task_*`（4 个）、`orchestrator_*`、`preview_html`、`send_file` | ✅ | 仅只读项 | ❌ |

- **本地镜像 ↔ 云端 Artifact**：Bot 在当前宿主机维持轻量目录 `~/.happy/bots/<slug>/`（`SOUL.md`、`MEMORY.md`、`memory/`），回合前后与云端 `Artifact` 双向同步，切换宿主机时自动拉取无缝接续。
- **双后台任务（复用 `ScheduledTask`）**：
  - `Look around`（硬只读巡检）：MCP 写工具不注册 + Agent 强制只读模式；
  - `Tidy-up`（夜间记忆整理）：绝对零工具运行，输出结构化补丁原子落盘，支持一键 Undo。

---

## 6. 定型 UI 与全端交互规范（已通过 HTML 原型验证）

> **核心原则**：常用功能直达、低频设置隐藏、100% 融入 Happy Next 原生视觉语言（**不碰左下角 `MachineRail`、无贯穿右侧页面的通栏横线、100% 复用原生 `<AgentInput />`**）。

### 6.1 融合新建会话入口（`/new` 零新增入口）

将现有 [SessionTypeSelector.tsx](../packages/happy-app/sources/components/SessionTypeSelector.tsx) 从 2 选 1 升级为 3 选 1：

```
[  当前目录  |  Worktree  |  Bot（账号级） ]
```

- 选 **`当前目录 / Worktree`**：完全保持现有交互不变；
- 切到 **`Bot（账号级）`**：
  - **无需必选目录**：只需选「运行节点（宿主机）」与「管理范围（`🌐 全部非私密会话` / `🎯 仅指定会话`）」；
  - 露出 1 行选填名称与 4 个轻量快速起点（自由描述 / Bug 排查 / PR 守门 / 巡检简报 / DooTask 协同）；
  - 权限策略、定时巡检、记忆整理等低频项全部收进「更多设置 ▾」；
  - 底部复用同一个 `<AgentInput />`（选 Agent / 模型 / 推理深度 / 权限），留空或输入职责直接点发送即创建。

### 6.2 统一会话列表与精准图标方案

1. **顶部账号级 Bots 区**：
   - 位于会话列表顶部（在「全部机器」及各单机视图下均全局可见，不出现在「与我共享」视图）；
   - 每个 Bot 拥有**独立圆角方形渐变头像**（`border-radius: 28%`，按 `bot.id` 生成，绝不重复）；
   - 选中某个 Bot 时，下方会话列表中它正在托管/监听的会话柔和淡蓝高亮，一目了然看到监管范围；
   - 保留可选的顶部动态焦点条（仅存在待批准/待拍板时浮现）或分段过滤（全部 / Bots / 托管中）。
2. **项目分组与普通会话行（彻底消灭重复目录图标）**：
   - **项目分组头**：独占该目录的 **`24px` 几何目录图标**（正常模式与紧凑模式统一只在项目头展示 1 次）；
   - **普通会话图标形状**：统一使用**正圆形**（`border-radius: 50%`），与圆角方形的 Bot 一眼区分；
   - **正常模式（`!compactSessionView`）**：
     - 项目底下的会话行不再重复目录头像，左侧放 **`34px` 正圆形轻 Agent 图标**（Claude / Codex / Gemini / Antigravity / Qoder，行高 `60px`）+ 状态角标；
     - 置顶 / 共享等非项目组独立行展示 `34px` 正圆形项目图标 + 项目名上下文；
     - 顶部账号级 Bots 行同样采用 **`34px` 圆角方形**独立头像（`border-radius: 28%`），与下方会话图标视觉体量和谐统一；
     - 右侧以极轻胶囊显示托管状态：`🤖 Scout`（托管中）/ `✋ 已接管`（软接管暂停）/ `👁 Nova`（只读监听）/ `🔒 私密`（密码学隔离）。
   - **紧凑模式（`compactSessionView`）**：
     - **项目底下的会话行不画头像**，行高 `42px`；
     - 左侧使用精确 **`24px` 居中状态点槽位**（左起 `14px`，中心 `26px`），与上方 `24px` 项目图标**正中垂直对齐**；
     - 接 `8px` 间距，会话名称左起 `46px`，与上方项目名称**严格左对齐**。

### 6.3 对话页、外层贯穿面板与覆盖式审批/拍板卡

1. **普通会话顶栏与软接管条**：
   - 顶栏右侧提供 `🤖 交给 Bot ▾` 轻量菜单：一键交给指定 Bot 托管 / 添加只读监听 / 解除绑定 / 设为私密（清空 `botDataKey`）；
   - 托管中时在聊天列内（`maxWidth: layout.maxWidth`）显示圆角状态胶囊，绝不画通栏横线，底部输入框始终可打字实现软接管。
2. **外层全高右侧 `BotPanel`（桌面端）与全屏滑出（手机端）**：
   - 桌面宽屏（`≥ 960px`）通过外层 `BotRightPanelDock` 与整个 `<Stack>` 平级并排（参照 `TerminalPanelDock` 模式），从顶到底完整贯穿，确保顶栏返回按钮、标题、聊天流和 `<AgentInput />` 严格居中对齐；
   - 面板极简 3 Tab：**`监管`**（当前托管与监听的跨机会话列表 + 动态 `+ 托管` 其他非私密会话）、**`记忆`**（`SOUL.md` / `MEMORY.md` 在线编辑 + 密钥拦截 + Undo）、**`设置`**（一键迁移大脑宿主机、管理范围、巡检/整理开关、暂停运行）；
   - 手机/窄屏（`< 960px`）点击顶栏「面板」全屏滑出。
3. **覆盖式待批准 / 多题拍板卡（1:1 复刻原生 `AskUserQuestionDock`）**：
   - 安全区 `paddingBottom` 放在 Dock 外层，确保卡片与 `<AgentInput />` 底部边缘像素级对齐；
   - 展开时平滑覆盖输入区域（零跳动），支持编号 `1/2/3` 单选、复选框多选、`推荐` 标记、自定义输入与 `跳过`；
   - 点右上角 `⌄` 收起为输入框正上方的居中胶囊，随时恢复自由输入。

---

## 7. 分阶段实施路线与验收标准

### Phase 1：核心闭环（账号级 Bot + `botDomainKey` + 动态监听/软接管 + 定型 UI）
- **`happy-wire`**：新增 `bots.ts`（Zod Schemas、`botDomainKey` 派生常量、`BotSessionWatch` 与 `BotItemAsk` 契约、`NO_REPLY` 解析），执行 `yarn build`。
- **`happy-server`**：
  - Prisma Migration 新增 `Bot`、`BotSessionWatch`（含单写部分唯一索引）、`BotItem`、`BotItemEvent`、`Session.botDataKey`、`ScheduledTask.botId/botRunMode`；
  - 新增 `botRoutes.ts`（CRUD、宿主机迁移、动态增删监听、软接管事务、Ask 回答 Outbox）与生命周期事件路由器（防环、6 轮熔断、离线合并去重）。
- **`happy-cli`**：
  - 支持 `Machine.botDomainKey` 解包与新建普通会话自动双写 `Session.botDataKey`；
  - 在 `startHappyServer.ts` 接入 `session_*` & `bot_*` MCP 工具（7 大 Agent 全生效）；
  - 实现 `~/.happy/bots/<slug>/` 与云端 `Artifact` 双向同步 + 记忆防误删/密钥守卫。
- **`happy-app`**：
  - 升级 `/new`（`SessionTypeSelector` 增加 `Bot` 选项）；
  - 升级 `SessionsList` / `ActiveSessionsGroup` / `ActiveSessionsGroupCompact`（目录头独占图标、正常模式 `34px` 正圆 Agent 图标、紧凑模式 `24px` 居中状态点精确对齐、顶部 `34px` 圆角方形 Bots 区与联动高亮）；
  - 落地普通会话「交给 Bot / 软接管 / 私密」交互、外层 `BotRightPanelDock` 与覆盖式 `BotAskCardDock`。
- **验收闭环**：在 `/new` 创建一个账号级研发 Bot → 将 Mac mini 和 Linux 上正在跑的两个普通会话交给它托管 → 其中一个设私密确认 Bot 不可见 → Linux 会话跑完自动通过生命周期唤醒 Bot → Bot 发覆盖式拍板卡，Mac mini 会话触发推送权限穿透到手机批准 → 人类在托管会话直接打字触发软接管，一键交回继续盯。

### Phase 2：自主后台巡检与记忆自进化
- 复用 `ScheduledTask` 落地硬只读 `Look around`（MCP 写工具硬裁剪）与零工具夜间 `Tidy-up`（带 diff 与一键 Undo）；
- 完善 App 首次开启 Bots 时的一键批量补齐历史会话 `botDataKey` 流程（支持勾选排除历史私密会话）；
- 完善 4 个精选开箱模板（Bug 排查、PR 守门、巡检简报、DooTask 协同）。

### Phase 3：全端生态深化（Watch + Voice + DooTask）
- 接通 iOS 锁屏可交互推送与 Apple Watch 表盘 Bot 待拍板计数/腕上审批；
- 扩展 `happy-voice`（`listBots` / `handoffSessionToBot` / `answerBotAsk`），实现纯语音遥控账号级分身；
- 深化 DooTask 联动与 `preview_html` 交互式多机巡检看板。
