# dsh-superagent-inbox

**中文** | [English](README.en.md)

> 为 [DeepSeek Harness](https://www.deepseek.com/en/harness/) 上的 [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) 补齐**企业微信智能机器人**与**本地文件收件箱**双 Source 插件：无需公网域名/IP，既能在企微群聊/私聊中直接收单、追问并交付结果，也能用一个本地文件夹零外部依赖跑通完整链路（并作为脚本与工作台的程序化派单通道）。

本项目是 dsh-superagent（DeepSeek Harness 团队的 Super-agent 研究原型）的**扩展发行版**：在官方 bundle 之上新增了企微智能机器人 Source（`./wecom-watch`）与本地收件箱 Source（`./inbox-watch`），其余核心代码保持上游原样，MIT 许可，出处见文末。

---

## 1. 背景：这套东西解决什么问题

DeepSeek Harness 团队在 2026-10-31 发布了文章 [《Super-agent 设计探索：迈向更自主的 Agent 系统》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)，并提出开源原型 dsh-superagent。其核心判断是：单任务 Coding Agent 已经可用，瓶颈转向**人的注意力**——一个人通常只能同时跟进 3–5 个活跃 Session。

Super-agent 用四个特征回应：**连续**（跨信道只有一个 Agent）、**高效**（多任务并发）、**主动**（事件驱动）、**持久**（异常自愈）。支撑它的五个模块：

| 模块 | 一句话 |
|---|---|
| 双层架构 | Router 层常驻路由（只分派、不执行），Worker 层上下文隔离并发执行 |
| 事件驱动 | 环境事件即 Trigger；两级过滤（程序 Fast Path + 模型 Slow Path）、订阅直通、Inline & Spill、链式召回 |
| 面向人的交互 | 异步 ReAct Loop；多信道带宽匹配（IM ≤100 词硬上限，只在需要人时说话） |
| 存算分离 | Agent Loop 无状态化，Session 状态入库，执行环境留在原地（BYOM） |
| Watchdog | 主系统外部的 Control Loop，既查基础设施也查任务实质进展 |

官方原型内置 GitHub 与飞书两个 Source（事件来源），均需配置对应的外部账号或机器人。**本项目补齐两条互补入口，共享同一套 `Trigger → Eval → Ticket → Worker → Channel` 异步调度链路：**

| Source 插件 | 接入方式 | 适用场景 | 核心特点 |
|---|---|---|---|
| **`wecom-watch`**（企微智能机器人） | API 模式 · WebSocket 长连接 | 团队群聊 / 私聊日常提单与协作 | 无需公网域名/IP；内置需求判型与确认 SOP；支持图片附件及企微/飞书文档读取 |
| **`inbox-watch`**（本地文件收件箱） | 本地目录投递 JSON（`in/` → `out/`） | 零依赖快速体验、工作台 / 脚本程序化派单 | 零外部账号依赖；天然幂等防重放、低耦合易集成 |

> `inbox` 最初是在没有企微机器人入口时用来跑通全链路的轻量化方案；接入企微机器人后，`inbox` 依然作为面向本地自动化、跨插件集成与无账号环境的极简通道长期保留。两个入口可独立启用，也可同时运行。

---

## 2. 安装（DeepSeek Harness）

前置：DeepSeek Harness `dsh ^0.2.1-alpha.2`、Node `^22.19 || >=24`、pnpm。

```bash
git clone [https://github.com/JHOpenDev/dsh-superagent-inbox.git](https://github.com/JHOpenDev/dsh-superagent-inbox.git)
cd dsh-superagent-inbox
pnpm install && pnpm check      # typecheck + 全部测试 + 构建 lib/
```

1. 插件安装后**零配置即可启动**：bundle 自带默认 `stateDir`（`~/.dsh/superagent-state`，跨平台自动计算；可用环境变量 `DSH_SUPERAGENT_STATE_DIR` 或在 profile 层覆盖）。
2. 重启 Harness，打开 **Superagent 侧边栏面板**完成基础部署引导（仓库、GitHub 账号——Worker 提交 PR 用）。
3. 按需配置事件来源（可单独启用，也可同时开启）：
   - **接入企业微信**：见第 3 节「企微入口」
   - **使用本地文件夹收件箱**：见第 4 节「本地收件箱（inbox）插件设计」

---

## 3. 企微入口（企业微信智能机器人 Source）

`./wecom-watch`：把企业微信智能机器人（API 模式 · WebSocket 长连接）作为事件来源——私聊、群里 @ 机器人直接进入 `Trigger → Eval → Ticket → Worker`，回复经 `aibot_send_msg` 推回原会话。**无需公网域名/IP。**

### 3.1 开通步骤

1. 企业微信管理后台创建智能机器人，选择 **API 模式**，**可用范围设为「多人使用」**（单人可用的机器人不推送群聊回调），记录 **Bot ID** 与 **Secret**。
2. 启用插件：patch 里将 `dsh-superagent-wecom` 改为 `disabled: false`，重启 Harness。
3. 面板 **Sources → 企微机器人** 填入 Bot ID / Secret（改动 10 秒内热生效，无需重启）；**评估 → 企微机器人 → 能发起工作的发送者** 加入企微 userid 白名单。
4. 把机器人拉进群或直接私聊，第一句消息即可在面板触发页看到会话。

### 3.2 行为约定

- **话题与直通**：同一会话 30 分钟内的连续消息归入同一话题（同一工单），追问直达 Worker；发 `/新需求` 开新需求。
- **需求收口 SOP**：需求判型与信息清单遵循 `skills/dsh-superagent-wecom/SKILL.md`：判型 → 清单追问 → 【需求小结】→ **业务明确确认后才派工**；相似请求先复述上次结论确认，不默认复用。
- **透明反馈**：被忽略的请求会把评估理由回推到会话（监视窗口 150 秒，覆盖 LLM 评估时限）；发送「你能做什么」秒回能力清单。
- **附件与文档读取**：图片/文件消息自动提取链接进入对话，图片可下载为模型可见附件（模型需支持视觉）；`doc.weixin.qq.com` 等企微文档链接由 Worker 经官方 `@wecom/cli` 读取内容，飞书链接走 `lark-cli`。
- **回复格式**：回复为企微 Markdown（编号逐行、重点加粗，末行「工单编号 `<id>`」）；飞书通道的 100 词上限不适用。

---

## 4. 本地收件箱（inbox）插件设计

`./inbox-watch`：通过本地目录的 JSON 文件完成派单与回执，适合零外部账号快速验证，以及被本地工作台、定时脚本或其他插件程序化调用。

### 4.1 面板配置

1. **Sources → Local inbox**：
   - `root`：收件箱根目录（绝对路径）
   - `conversations`：至少一个对话，如 `{ id: "ops", listen: "mentions" }`
2. **Eval → On each Source → Local inbox**：把你自己（`from` 的值）加入 allowed 白名单。

### 4.2 目录协议

```text
<root>/                      ← 面板里配置的收件箱根目录
  ops/                       ← 一个"对话"（conversation）
    in/                      ← 你把消息 JSON 投到这里
      done/                  ← 已被 Agent 接收的消息（自动移入，相当于读取游标）
    out/                     ← Agent 的回复 JSON 出现在这里
  town/                      ← 另一个对话，可以有不同的接收策略
```

### 4.3 消息与回复格式

**投放消息（`in/*.json`）**

```json
{
  "id": "m-001",              // 必填，对话内唯一（重放安全：Trigger id 由 conversation+id 派生）
  "from": "alice",            // 必填，发送者身份（进入 Policy 白名单判断）
  "text": "把设置页的保存按钮文案改成「保存更改」",
  "to": "agent",              // 可选：写 agent（或配置的 agentName）= 向智能体喊话 → 显式授权强度
  "at": "2026-11-01T10:00:00+08:00",
  "bot": false,               // 可选：true 标记为机器人/CI，永远不能自行授权工作
  "thread": "m-000",          // 可选：所属话题的根消息 id（同话题后续消息直通 Worker）
  "reply_to": "m-000",        // 可选：直接回复哪条消息（评估时展示上下文）
  "url": "https://..."        // 可选：原文链接
}
```

**Agent 回复（出现在 `out/*.json`，文件名即消息 id，天然幂等）**

```json
{
  "id": "d402...c1",
  "conversation": "ops",
  "to": "m-001",
  "thread": "m-001",
  "reply_to": "m-001",
  "from": "dsh-superagent",
  "text": "已提交 <产物路径>，可验收。",
  "at": "2026-11-01T10:12:33.000Z",
  "ticket_id": "T-0001"
}
```

### 4.4 使用示例

```bash
# 1) 投放一条工作请求
cat > $ROOT/ops/in/m-001.json <<'EOF'
{ "id": "m-001", "from": "alice", "to": "agent",
  "text": "把 README 的安装命令从 npm 改成 pnpm" }
EOF

# 2) 等 Router pass（秒级轮询）：面板会看到 Eval → accept → Ticket → Worker 运行
# 3) 结果出现在回复目录
cat $ROOT/ops/out/*.json
# 4) 在同话题追问（thread: "m-001"）会直通该工单的 Worker，无需再 @
```

同话题后续消息（带 `thread` 字段）经**订阅直通**直达 Worker，不消耗 Router 判断；一段纯闲聊会被两级过滤安静丢弃（面板 Sources 页可见 `filtered` 审计）。

### 4.5 与 Super-agent 领域模型的集成点

| 领域概念 | inbox 的映射 |
|---|---|
| Trigger | 一个消息文件；id = `key('inbox', conversation, id)`，重放安全 |
| Thread | `<conversation>:<根消息 id>`——同话题连续消息构成事件流，**订阅直通**由此生效 |
| Actor / Policy | `from` 进白名单；`to: agent` 即显式喊话（explicit 强度）；bot 消息最多成为推断候选 |
| Admission | 每个对话一行准入表：`mentions`（仅 @）或 `all`（全部消息） |
| Channel | 回复写 `out/`，以消息 id 幂等（`wx` 标志），永不"永久失败" |
| threadContext | 评估时读取该话题全部消息（含 Agent 回复，标记 bot），分页供链式召回 |
| Worker 环境变量 | `DSH_SUPERAGENT_INBOX_CONVERSATION` 告诉 Worker 工单来自哪个对话 |

安全模型沿用 dsh-superagent 的完整 Policy：不在白名单里的人、bot、CI **不能授权工作**；白名单 + 显式喊话才产生 explicit 工单；观察性工作（auto 模式的规则匹配）只在你启用并写明规则后发生。

---

## 5. 验证与版本要求

**单元与构建**：`pnpm check`（tsc + vitest + tsdown）1202/1204 通过；唯一失败项是上游 `environment.spec` 的 git 报错文案断言（本机 git 文案差异，未修改的上游基线同样失败）。新增 `tests/inbox.spec.ts` 7 项全绿。

**真实运行时端到端**（DeepSeek Harness `dsh 0.2.1-rc.3`，专用 superagent profile）：

```text
收件箱投放 m-015 → Trigger 接收(移入 done/) → 评估接单(白名单+to:agent=explicit)
→ 创建工单 → Worker 会话(bash/fs/gh 可用) → 修改 README → 提交分支
→ PR #1 创建 → out/ 收到交付回复(≤100词, 附 PR 链接)
```

期间同样验证了：同 Thread 追问被评估按"同一请求已由工单承接"去重；显式停止指令经评估收回授权；纯闲聊被两级过滤安静丢弃（面板可见 `filtered` 审计）。

**版本要求（重要）**：bundle 依赖的 `@deepseek-ai/dsh-*` 工具包必须与运行时 DSH 版本一致——加载器会禁用版本不匹配的预设插件行（症状：Worker 会话没有 bash/fs/gh 工具，面板可能报 `modelCatalog` 缺方法）。本仓库当前锁定 `0.2.2-rc.1`；搭配更早的 DSH 运行时（如 `0.2.1-rc.3`）时请升级运行时或同步降依赖。

---

## 6. ZCode 适配器（adapters/zcode-plugin）

同一套架构思想在 ZCode 上的移植（技能 + 斜杠命令实现：Router=主会话、Worker=后台子代理、订阅直通=SendMessage、Watchdog=巡检命令）。它不依赖本 bundle，安装方法见 [adapters/zcode-plugin/README.md](adapters/zcode-plugin/README.md)。两个实现的领域术语保持一致（Trigger/Thread/Ticket/Mandate/Watchdog），可作为"harness 无关的 Super-agent 架构"的对照样本。

---

## 7. 出处与致谢

- 架构与领域模型来自 DeepSeek Harness 团队的文章与实践：**《Super-agent 设计探索：迈向更自主的 Agent 系统》**（微信公众号「DeepSeek Harness 团队」，2026-10-31）与官方原型 [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype)（MIT）。本仓库绝大部分代码属于他们——本项目的增量包括企业微信智能机器人 Source（`./wecom-watch`）及配套需求收口技能（`skills/dsh-superagent-wecom/SKILL.md`）、本地文件收件箱 Source（`src/sources/inbox.ts`、`tests/inbox.spec.ts`）、bundle 接线与文档。
- 遵循原型的哲学：**尽可能少占用人的注意力，尽可能多地交付价值。** 无论是企微机器人还是本地 `inbox`，均默认只接收白名单发送者的有效工作请求，只在需要确认需求、人工介入或交付结果时才回写原通道。
- License: [MIT](LICENSE)（保留原许可与版权）。
