# dsh-superagent-inbox

[中文](README.md) | **English**

> Adds dual **WeCom intelligent-robot** and **local file inbox** Source plugins to [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) on [DeepSeek Harness](https://www.deepseek.com/en/harness/): no public domain or IP required. Intake, clarify, and deliver work directly in WeCom group/direct chats, or drive the entire pipeline with zero external dependencies using a local folder (ideal for programmatic dispatch from scripts and workbenches).

This project is an **extended distribution** of dsh-superagent (the Super-agent research prototype from the DeepSeek Harness team): it adds a WeCom intelligent-robot Source (`./wecom-watch`) and a local inbox Source (`./inbox-watch`) on top of the official bundle; all other core code is kept as upstream, MIT licensed, credits at the bottom.

---

## 1. Background: what problem this solves

On 2026-10-31 the DeepSeek Harness team published [《Super-agent 设计探索：迈向更自主的 Agent 系统》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg) and open-sourced the dsh-superagent prototype. Their core observation: single-task coding agents already work; the bottleneck has moved to **human attention** — one person can typically track only 3–5 active sessions.

Super-agent answers with four traits: **continuous** (one agent across channels), **efficient** (concurrent tasks), **proactive** (event-driven), **persistent** (self-healing). Five modules back it up:

| Module | In one line |
|---|---|
| Two-layer architecture | A resident Router layer (dispatches only, never executes) + context-isolated concurrent Workers |
| Event-driven | Environment events are Triggers; two-stage filtering (programmatic Fast Path + model Slow Path), subscription passthrough, Inline & Spill, chained recall |
| Human-facing interaction | Async ReAct loop; per-channel bandwidth matching (hard ≤100-word cap on IM, speaks only when a human is needed) |
| State/compute separation | Stateless agent loop, session state in the DB, execution environment left in place (BYOM) |
| Watchdog | A control loop outside the main system that checks both infrastructure and real task progress |

The official prototype ships GitHub and Feishu Sources (event origins), both requiring external account or bot configuration. **This project adds two complementary entries sharing the same `Trigger → Eval → Ticket → Worker → Channel` async pipeline:**

| Source plugin | Integration | Best for | Key traits |
|---|---|---|---|
| **`wecom-watch`** (WeCom intelligent robot) | API mode · WebSocket long connection | Daily team intake and collaboration in group/direct chats | No public domain/IP; built-in requirement triage & confirmation SOP; image attachments & WeCom/Feishu doc reading |
| **`inbox-watch`** (Local file inbox) | Drop JSON files into local dirs (`in/` → `out/`) | Zero-dependency quick start, programmatic dispatch from workbenches/scripts | Zero external account dependency; naturally idempotent, replay-safe, and loosely coupled |

> `inbox` was originally built as a lightweight way to run the full pipeline before a WeCom bot entry existed. With WeCom now supported, `inbox` remains a first-class, minimal channel for local automation, cross-plugin integration, and account-free environments. Both entries can be enabled independently or run side by side.

---

## 2. Installation (DeepSeek Harness)

Prerequisites: DeepSeek Harness `dsh ^0.2.1-alpha.2`, Node `^22.19 || >=24`, pnpm.

```bash
git clone [https://github.com/JHOpenDev/dsh-superagent-inbox.git](https://github.com/JHOpenDev/dsh-superagent-inbox.git)
cd dsh-superagent-inbox
pnpm install && pnpm check      # typecheck + full test suite + build lib/
```

1. The plugin starts **with zero configuration**: the bundle ships a default `stateDir` (`~/.dsh/superagent-state`, computed cross-platform; override with the `DSH_SUPERAGENT_STATE_DIR` env var or at the profile layer).
2. Restart Harness and open the **Superagent side panel** to finish the base deployment walkthrough (repo, GitHub account — used by Workers to open PRs).
3. Configure your event source(s) (enable either one or both):
   - **Connect WeCom**: see Section 3 (WeCom entry)
   - **Use the local folder inbox**: see Section 4 (Local inbox plugin)

---

## 3. WeCom entry (WeCom intelligent-robot Source)

`./wecom-watch`: turns the WeCom intelligent robot (API mode · WebSocket long connection) into an event source — direct chats and group @-mentions enter `Trigger → Eval → Ticket → Worker`, and replies are pushed back to the chat via `aibot_send_msg`. **No public domain/IP required.**

### 3.1 Setup

1. In the WeCom admin console, create an intelligent robot, choose **API mode**, set **availability to multi-user** (single-user robots receive no group callbacks), and note the **Bot ID** and **Secret**.
2. Enable the plugin: set `dsh-superagent-wecom` to `disabled: false` in the patch and restart Harness.
3. In the panel under **Sources → WeCom bot**, fill in the Bot ID / Secret (hot-reloads within 10 s, no restart needed); under **Eval → WeCom bot → senders who may originate work**, add the WeCom userid allowlist.
4. Add the robot to a group or chat with it directly; the first message appears on the panel's trigger page.

### 3.2 Behavior

- **Topics & passthrough**: Consecutive messages within 30 minutes in one chat join the same topic (one ticket), with follow-ups going straight to the Worker; send `/新需求` to start a new request.
- **Requirement triage SOP**: Classification and information checklists follow `skills/dsh-superagent-wecom/SKILL.md`: classify → ask until complete → 【requirement summary】 → **dispatch only after explicit business confirmation**; similar requests are re-confirmed and never silently reused.
- **Transparent feedback**: Ignored requests have the assessment reason pushed back to the chat (watch window 150 s, covering the LLM assessment budget); asking "what can you do" returns the capability list instantly.
- **Attachments & docs**: Image/file messages have their links extracted into the conversation, and images download as model-visible attachments (the model must support vision); `doc.weixin.qq.com` document links are read by the Worker via the official `@wecom/cli`, and Feishu links via `lark-cli`.
- **Reply formatting**: Replies use WeCom Markdown (numbered lines, bold key points, last line `「工单编号 <id>」`); the Feishu 100-word cap does not apply.

---

## 4. Local inbox plugin (`inbox`)

`./inbox-watch`: dispatches tickets and receives replies through JSON files in local directories — suited for zero-account evaluation as well as programmatic integration with local workbenches, scheduled scripts, or other plugins.

### 4.1 Panel configuration

1. **Sources → Local inbox**:
   - `root`: inbox root directory (absolute path)
   - `conversations`: at least one conversation, e.g. `{ id: "ops", listen: "mentions" }`
2. **Eval → On each Source → Local inbox**: add yourself (your `from` value) to the allowed list.

### 4.2 Directory protocol

```text
<root>/                      ← inbox root configured in the panel
  ops/                       ← one "conversation"
    in/                      ← you drop message JSON files here
      done/                  ← messages the agent has consumed (moved automatically = read cursor)
    out/                     ← the agent's reply JSON appears here
  town/                      ← another conversation, possibly with a different admission policy
```

### 4.3 Message and reply formats

**Incoming message (drop into `in/*.json`)**

```json
{
  "id": "m-001",              // required, unique per conversation (replay-safe: Trigger id derives from conversation+id)
  "from": "alice",            // required, sender identity (checked against the Policy allowlist)
  "text": "Change the settings page save button label to 'Save changes'",
  "to": "agent",              // optional: agent (or configured agentName) = explicitly addressing the agent → explicit authorization strength
  "at": "2026-11-01T10:00:00+08:00",
  "bot": false,               // optional: true marks a bot/CI sender, which can never authorize work on its own
  "thread": "m-000",          // optional: root message id of the topic (follow-ups in the topic go straight to the Worker)
  "reply_to": "m-000",        // optional: which message this replies to (shown as context during evaluation)
  "url": "https://..."        // optional: original link
}
```

**Agent reply (appears in `out/*.json`; filename = message id, naturally idempotent)**

```json
{
  "id": "d402...c1",
  "conversation": "ops",
  "to": "m-001",
  "thread": "m-001",
  "reply_to": "m-001",
  "from": "dsh-superagent",
  "text": "Committed <artifact path>, ready for review.",
  "at": "2026-11-01T10:12:33.000Z",
  "ticket_id": "T-0001"
}
```

### 4.4 Usage example

```bash
# 1) Drop a work request
cat > $ROOT/ops/in/m-001.json <<'EOF'
{ "id": "m-001", "from": "alice", "to": "agent",
  "text": "Change the README install command from npm to pnpm" }
EOF

# 2) Wait for the Router pass (polls in seconds): the panel shows Eval → accept → Ticket → Worker running
# 3) The result lands in the reply directory
cat $ROOT/ops/out/*.json
# 4) Follow-ups in the same topic (thread: "m-001") go straight to that ticket's Worker, no @ needed
```

Follow-ups in the same topic (with a `thread` field) reach the Worker via **subscription passthrough** without spending Router judgment; pure small talk is quietly dropped by the two-stage filter (visible as `filtered` audit on the panel's Sources page).

### 4.5 Integration points with the Super-agent domain model

| Domain concept | inbox mapping |
|---|---|
| Trigger | One message file; id = `key('inbox', conversation, id)`, replay-safe |
| Thread | `<conversation>:<root message id>` — consecutive messages in a topic form an event stream; **subscription passthrough** builds on this |
| Actor / Policy | `from` goes through the allowlist; `to: agent` is explicit addressing (explicit strength); bot messages can at most become inferred candidates |
| Admission | One admission row per conversation: `mentions` (only @) or `all` (every message) |
| Channel | Replies are written to `out/`, idempotent by message id (`wx` flag), never "permanently failed" |
| threadContext | All messages of the topic are read during evaluation (including agent replies, marked bot), paged for chained recall |
| Worker env var | `DSH_SUPERAGENT_INBOX_CONVERSATION` tells the Worker which conversation the ticket came from |

The security model reuses dsh-superagent's full Policy: people not on the allowlist, bots, and CI **cannot authorize work**; allowlist + explicit addressing produces explicit tickets; observational work (rule matching in auto mode) happens only after you enable it and write the rules.

---

## 5. Verification and version requirements

**Unit & build**: `pnpm check` (tsc + vitest + tsdown) — 1202/1204 pass; the only failure is an upstream `environment.spec` assertion on git's error wording (locale difference on this machine; the unmodified upstream baseline fails the same way). The new `tests/inbox.spec.ts`: 7/7 green.

**Real end-to-end run** (DeepSeek Harness `dsh 0.2.1-rc.3`, dedicated superagent profile):

```text
Drop m-015 into the inbox → Trigger consumed (moved to done/) → Eval accepts (allowlist + to:agent = explicit)
→ Ticket created → Worker session (bash/fs/gh available) → edits README → commits a branch
→ PR #1 opened → out/ receives the delivery reply (≤100 words, PR link attached)
```

Also verified along the way: same-thread follow-ups are deduplicated by Eval as "already covered by the ticket"; explicit stop instructions retract authorization via Eval; pure small talk is quietly dropped by the two-stage filter (`filtered` audit visible in the panel).

**Version requirement (important)**: the `@deepseek-ai/dsh-*` tool packages the bundle depends on must match the runtime DSH version — the loader disables mismatched preset plugin lines (symptom: Worker sessions have no bash/fs/gh tools, and the panel may report a missing `modelCatalog` method). This repo currently pins `0.2.2-rc.1`; when paired with an older DSH runtime (e.g. `0.2.1-rc.3`), either upgrade the runtime or lower the dependencies in lockstep.

---

## 6. ZCode adapter (`adapters/zcode-plugin`)

A port of the same architecture to ZCode (implemented as skills + slash commands: Router = main session, Worker = background subagents, subscription passthrough = SendMessage, Watchdog = inspection commands). It doesn't depend on this bundle; installation is in [adapters/zcode-plugin/README.md](adapters/zcode-plugin/README.md). Both implementations use identical domain terms (Trigger/Thread/Ticket/Mandate/Watchdog) and can serve as reference samples of a "harness-agnostic Super-agent architecture".

---

## 7. Credits

- The architecture and domain model come from the DeepSeek Harness team's article and practice: **《Super-agent 设计探索：迈向更自主的 Agent 系统》** (WeChat official account "DeepSeek Harness 团队", 2026-10-31) and the official prototype [deepseek-ai/dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) (MIT). The vast majority of the code in this repo is theirs — this project's delta includes the WeCom intelligent-robot Source (`./wecom-watch`) and its requirement-triage skill (`skills/dsh-superagent-wecom/SKILL.md`), the local file inbox Source (`src/sources/inbox.ts`, `tests/inbox.spec.ts`), the bundle wiring, and this documentation.
- Following the prototype's philosophy: **take as little human attention as possible, deliver as much value as possible.** Both the WeCom robot and the local `inbox` Source only accept actionable work from allowlisted senders by default, and only reply to the originating channel when requirement confirmation, human intervention, or final delivery is needed.
- License: [MIT](LICENSE) (original license and copyright preserved).
