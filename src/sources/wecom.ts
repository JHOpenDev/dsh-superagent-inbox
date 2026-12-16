/**
 * The WeCom Source: dsh-superagent driven by 企业微信智能机器人 over its WebSocket long connection
 * (wss://openws.work.weixin.qq.com, `aibot_subscribe` auth with a Bot ID + Secret). Group callbacks arrive only
 * when someone @-mentions the bot; direct chats always arrive. Replies are pushed with `aibot_send_msg`, so an
 * agent may answer minutes later without holding the callback open. The protocol follows the `wecom-aibot-ws`
 * reference client: JSON frames, a `req_id` header per request, and an application-level `ping` keepalive.
 */
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises'
import { dirname, extname, join, basename } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import WebSocket from 'ws'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type ScopeResult, type Trigger } from '../core/index.ts'
import type { Commands } from '../infra/commands.ts'
import { family, record } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { ContextMessage, SourceKind } from './kind.ts'

export const SOURCE = 'wecom'
/** How many thread messages one `threadContext.read` page returns. */
const PAGE_SIZE = 50
/** The WebSocket endpoint of the WeCom intelligent-bot long connection; overridable for tests. */
const WECOM_WS_URL = 'wss://openws.work.weixin.qq.com'
/** Heartbeats without one inbound frame, on a connection 企微 has answered before, that mark it half-open. */
const SILENT_HEARTBEATS = 1.5
/** How long the opening handshake may take; a gateway that accepts the connection and never answers fails after it. */
const HANDSHAKE_MS = 15_000

/** Per-thread message history, per-chat active topic, and the ids of replies already pushed. */
const KV_THREAD = family<(ContextMessage & { root: string })[], [thread: string]>('wecom-thread:')
const KV_TOPIC = family<{ root: string; at: string }, [chat: string]>('wecom-topic:')
const KV_SENT = record<string[]>(`${SOURCE}-sent`)

// ---------- Config ----------

const ConfigSchema = z.object({
  /** The Bot ID (`aib_…`) of the intelligent robot; empty waits for the operator. */
  botId: z.string().trim().default(''),
  /** The robot's Secret from the 企微 admin console's API 配置 page. */
  secret: z.string().trim().default(''),
  /** Whether direct (single) chats are received; groups are always received, @-only by the platform. */
  directMessages: z.boolean().default(true),
  /** A one-shot reply sent for every received message; empty keeps the bot silent until the agent answers. */
  ackReply: z.string().trim().default(''),
  /** Minutes a chat stays on one topic: follow-ups join the running ticket's thread; `/新需求` starts a new one. */
  topicIdleMinutes: z.number().int().min(1).max(1440).default(30),
  /** Thread messages kept per thread for assessments; older ones are dropped. */
  historyPerThread: z.number().int().min(10).max(500).default(100),
  /** Seconds between application-level keepalive pings. */
  heartbeatSeconds: z.number().int().min(5).max(300).default(28),
  /** Overrides the built-in capability introduction replied to "你能做什么" questions; empty uses the built-in text. */
  capabilityReply: z.string().default(''),
}).strict()
export type WecomConfig = z.infer<typeof ConfigSchema>

// ---------- Protocol ----------

/** One normalized inbound message of `aibot_msg_callback`; the id falls back to the frame's `req_id` when 企微 sends none. */
export interface WecomMessage {
  reqId: string
  msgId: string
  chatId: string
  userId: string
  chatType: 'group' | 'single'
  msgType: string
  text: string
  at: string
}

interface Frame { cmd?: string; headers?: { req_id?: string }; body?: Record<string, unknown>; errcode?: number }

/** The part of the WebSocket API the connection uses; the `ws` client satisfies it, tests substitute a fake. */
interface WecomSocket {
  readonly readyState: number
  send(data: string): unknown
  close(): unknown
  /** Drops the socket at once, without the close handshake a half-open connection never completes. */
  terminate?(): unknown
  onopen: (() => void) | null
  onclose: (() => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onerror: ((error: unknown) => void) | null
}

/**
 * Opens the long connection with `ws`, the client 企微's own Node SDK uses. 企微's server upgrades only requests whose
 * `Connection` and `Upgrade` header names are capitalized, and answers Node's built-in WebSocket, which sends them in
 * lower case, with a plain 404.
 */
const openSocket = (url: string | undefined, timeoutMs: number): WecomSocket =>
  new WebSocket(url ?? WECOM_WS_URL, { handshakeTimeout: timeoutMs }) as unknown as WecomSocket

/** Valid timestamp in ISO form, or `fallback` when `value` does not parse. */
function time(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value > 1e12 ? value : value * 1000).toISOString()
  if (typeof value === 'string' && value) { const at = new Date(value); if (!Number.isNaN(at.getTime())) return at.toISOString() }
  return fallback
}

/**
 * Normalizes one `aibot_msg_callback` frame into a message, or undefined for any other frame. A group chat carries
 * its own `chatid`; a direct chat is keyed by the sender's userid, which then also addresses replies.
 */
export function normalizeCallback(frame: Frame, now = new Date().toISOString()): WecomMessage | undefined {
  if (frame.cmd !== 'aibot_msg_callback') return undefined
  const reqId = String(frame.headers?.req_id ?? '')
  const body = frame.body ?? {}
  const from = body.from as Record<string, unknown> | undefined
  const userId = String(body.userid ?? from?.userid ?? '')
  const chatType = String(body.chattype ?? 'single') === 'group' ? 'group' as const : 'single' as const
  const chatId = String(body.chatid ?? '').trim() || userId
  if (!chatId) return undefined
  let text = String((body.text as Record<string, unknown> | undefined)?.content ?? body.content ?? '').trim()
  const msgType = String(body.msgtype ?? 'text')
  // 图片/文件回调把媒体链接转成带标记的文本行, 让需求里的截图和文档以链接形式进入对话; 链接由 threadContext 的图片读取下载为附件。
  const media = body.image as Record<string, unknown> | undefined
  const file = body.file as Record<string, unknown> | undefined
  const link = String(media?.url ?? media?.url_path ?? file?.url ?? '').trim()
  if (!text && link) text = `[${msgType === 'image' ? '图片' : '文件'}] ${link}`
  return { reqId, chatId, userId, chatType, msgType, text,
    msgId: String(body.msgid ?? body.msg_id ?? reqId), at: time(body.timestamp ?? body.create_time ?? body.at, now) }
}

/** An app-level request frame with a fresh request id. */
const request = (cmd: string, body: Record<string, unknown>): Frame =>
  ({ cmd, headers: { req_id: `${cmd}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}` }, body })

/**
 * The persistent WebSocket long connection: subscribes with the Bot ID + Secret, hands callbacks to `onMessage`
 * (whose string return becomes the callback's one-shot stream reply), and pushes replies with `aibot_send_msg`.
 * Reconnects with a capped backoff, and keeps the connection alive with application-level pings whose answers, or the
 * lack of them, tell a living connection from one that went silent.
 */
export class WecomConnection {
  private socket?: WecomSocket
  private readonly pending = new Map<string, { resolve: (frame: Frame) => void; timer: NodeJS.Timeout }>()
  /** Aborted by `stop()`, so a reconnect waiting out its backoff gives up at once. */
  private readonly halting = new AbortController()
  private backoff = 2
  private stopped = false
  private keepalive?: NodeJS.Timeout
  /** True once auth succeeded and until the socket closes. */
  connected = false

  constructor(private readonly options: { botId: string; secret: string; heartbeatSeconds: number; url?: string; handshakeMs?: number; factory?: () => WecomSocket },
    private readonly onMessage: (message: WecomMessage) => Promise<string | void>,
    private readonly onState: (state: 'ready' | 'error', detail: string) => void) {}

  /** Runs the connect → subscribe → serve → reconnect loop until `stop()`. */
  async run(): Promise<void> {
    while (!this.stopped) {
      const socket = this.options.factory?.() ?? openSocket(this.options.url, this.options.handshakeMs ?? HANDSHAKE_MS)
      this.socket = socket
      try {
        await this.serve(socket)
      } catch (error) {
        if (!this.stopped) this.onState('error', String(error))
      }
      this.connected = false
      clearInterval(this.keepalive)
      if (this.stopped) return
      await delay(this.backoff * 1000, undefined, { signal: this.halting.signal }).catch(() => {})
      this.backoff = Math.min(30, this.backoff * 1.8)
    }
  }

  /** Opens the socket, subscribes, then serves frames until the socket closes. */
  private async serve(socket: WecomSocket): Promise<void> {
    let lastInbound = Date.now()
    // How many of our pings 企微 has answered on this socket; only once it has does silence below mean a dead connection.
    let answered = 0
    // Frames are dispatched from the start: the subscribe ack itself arrives through the same path.
    socket.onmessage = event => {
      lastInbound = Date.now()
      try {
        const frame = typeof event.data === 'string' ? JSON.parse(event.data) as Frame : undefined
        if (frame?.cmd === 'pong' || String(frame?.headers?.req_id ?? '').startsWith('ping_')) answered += 1
        this.dispatch(socket, frame)
      } catch { /* one bad frame is not fatal */ }
    }
    // `ws` reports a failed handshake as an error and then a close: the error says why, and without a listener it would be thrown.
    let failure = 'closed before open'
    socket.onerror = error => { failure = error instanceof Error ? error.message : String(error) }
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve()
      socket.onclose = () => reject(new Error(failure))
    })
    if (this.stopped) return
    const ack = await this.ask(socket, request('aibot_subscribe', { bot_id: this.options.botId, secret: this.options.secret }), 15000)
    const errcode = Number(ack?.body?.errcode ?? ack?.errcode ?? -1)
    if (!ack || errcode !== 0) throw new Error(`aibot_subscribe failed: ${JSON.stringify(ack ?? 'timeout')}`)
    this.connected = true
    this.backoff = 2
    this.onState('ready', '')
    this.keepalive = setInterval(() => {
      try { socket.send(JSON.stringify(request('ping', {}))) }
      catch { this.drop(socket) /* a refused ping means a dead socket: drop it so the loop connects again */ }
      // A write succeeds on a half-open connection too, so it is an unanswered ping, not a failed one, that tells:
      // after sleep or a network change nothing inbound arrives, and nothing will ever close the socket by itself.
      if (answered && Date.now() - lastInbound > SILENT_HEARTBEATS * this.options.heartbeatSeconds * 1000) this.drop(socket)
    }, this.options.heartbeatSeconds * 1000)
    await new Promise<void>(resolve => { socket.onclose = () => resolve() })
  }

  /** Drops a socket that cannot serve: terminated outright, since a half-open connection never completes a close. */
  private drop(socket: WecomSocket): void {
    try { if (socket.terminate) socket.terminate(); else socket.close() } catch { /* already closed */ }
  }

  /** Sends one request and resolves with the first ack frame naming its `req_id`, or undefined after `ms`. */
  private ask(socket: WecomSocket, frame: Frame, ms: number): Promise<Frame | undefined> {
    const reqId = String(frame.headers?.req_id)
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.pending.delete(reqId); resolve(undefined) }, ms)
      this.pending.set(reqId, { resolve: ack => { clearTimeout(timer); resolve(ack) }, timer })
      socket.send(JSON.stringify(frame))
    })
  }

  /** Routes one frame: an ack resolves its pending request; a callback goes to the handler, whose reply is sent as a one-shot stream. */
  private dispatch(socket: WecomSocket, frame?: Frame): void {
    if (!frame) return
    const reqId = String(frame.headers?.req_id ?? '')
    const pending = this.pending.get(reqId)
    if (pending) { this.pending.delete(reqId); pending.resolve(frame); return }
    if (frame.cmd !== 'aibot_msg_callback') return
    const message = normalizeCallback(frame)
    if (!message) return
    void Promise.resolve(this.onMessage(message)).then(reply => {
      if (!reply) return
      socket.send(JSON.stringify({ cmd: 'aibot_respond_msg', headers: { req_id: message.reqId },
        body: { msgtype: 'stream', stream: { id: `st_${Math.random().toString(36).slice(2, 12)}`, finish: true, content: reply } } }))
    }).catch(() => { /* the Source loop reports handler failures through its health */ })
  }

  /** Pushes one Markdown message to `chatId`, resolving with the platform ack; rejects when offline or refused. */
  async send(chatId: string, content: string, timeoutMs = 12000): Promise<void> {
    const socket = this.socket
    if (!socket || !this.connected) throw new Error('The WeCom connection is offline')
    const ack = await this.ask(socket, request('aibot_send_msg', { chatid: chatId, msgtype: 'markdown', markdown: { content } }), timeoutMs)
    const errcode = Number(ack?.body?.errcode ?? ack?.errcode ?? -1)
    if (!ack || errcode !== 0) throw new Error(`aibot_send_msg failed: ${JSON.stringify(ack ?? 'timeout')}`)
  }

  stop(): void {
    this.stopped = true
    this.halting.abort()
    clearInterval(this.keepalive)
    // Settle every in-flight ask so `serve` and `send` callers return instead of awaiting a closed socket forever.
    for (const { resolve, timer } of this.pending.values()) { clearTimeout(timer); resolve({ errcode: -1 }) }
    this.pending.clear()
    try { this.socket?.close() } catch { /* already closing */ }
  }
}

// ---------- Triggers ----------

/** The prefix that forces the next message to start a fresh topic instead of joining the chat's active one. */
export const NEW_TOPIC_PREFIX = '/新需求'

/** Text with a `/新需求` prefix removed; `fresh` marks that the message begins a new topic. */
export function stripNewTopic(text: string): { text: string; fresh: boolean } {
  const stripped = text.replace(/^\/?新需求[:：]?\s*/, '')
  return stripped === text ? { text, fresh: false } : { text: stripped || '(新需求)', fresh: true }
}

/** The topic root of a message: its own id when no topic is active, the prefix forced a new one, or the old one expired. */
export function topicOf(message: WecomMessage, fresh: boolean, active: { root: string; at: string } | undefined, idleMinutes: number, now = Date.now()): string {
  const expired = !active || now - new Date(active.at).getTime() > idleMinutes * 60_000
  return fresh || expired ? message.msgId : active.root
}

/**
 * The Trigger of one WeCom message: every received message is addressed (groups deliver @-mentions only), and the
 * topic root binds follow-ups to the thread of the conversation they continue.
 */
export function wecomTrigger(message: WecomMessage, root: string): Trigger {
  const thread = `${message.chatId}:${root}`
  return {
    id: key(SOURCE, message.chatId, message.msgId),
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: message.userId || message.chatId },
    human: true,
    addressed: message.chatType === 'single' ? 'direct' : 'mention',
    at: message.at,
    text: message.text,
    channel: { source: SOURCE, thread: threadKey({ source: SOURCE, id: thread }), address: { chatid: message.chatId, message: message.msgId, root } },
    meta: { chatId: message.chatId, messageId: message.msgId, root, chatType: message.chatType, userId: message.userId },
  }
}

// ---------- Thread history ----------

async function appendHistory(ctx: SourceContext, config: WecomConfig, thread: string, entry: ContextMessage & { root: string }): Promise<void> {
  const stored = (ctx.state.get(KV_THREAD(thread)) ?? []).filter(item => item.id !== entry.id)
  stored.push(entry)
  ctx.state.set(KV_THREAD(thread), stored.slice(-config.historyPerThread))
}

/** Reads a page of one WeCom topic (all messages sharing its root), the root itself, or the replied-to message. */
export const wecomThreadContext = {
  messageId: (trigger: Trigger): string => String(trigger.meta.messageId ?? ''),
  async read(_commands: Commands, trigger: Trigger, part: 'thread' | 'root' | 'parent', cursor: string | undefined, _config: WecomConfig) {
    const root = String(trigger.meta.root ?? '')
    const all = historyReader?.(`${String(trigger.meta.chatId ?? '')}:${root}`) ?? []
    const messages = part === 'thread' ? all.filter(item => item.root === root)
      : part === 'root' ? all.filter(item => item.id === root)
      : all.filter(item => item.id === String(trigger.meta.replyTo ?? ''))
    const offset = Number(cursor ?? 0) || 0
    const page = messages.slice(offset, offset + PAGE_SIZE)
    return { messages: page.map(({ root: _root, ...item }) => item),
      ...(offset + PAGE_SIZE < messages.length ? { next: String(offset + PAGE_SIZE) } : {}), body: { messages: page } }
  },
  /** 图片以链接形式写在消息文本里: 只认本会话消息文本中的 http(s) 图片链接, 不接受任意远程地址。 */
  images: (text: string): string[] => [...new Set(text.match(/https?:\/\/\S+?\.(?:png|jpe?g|webp|gif)(?:\?\S*)?/gi) ?? [])],
  /** 下载消息文本中的图片链接为模型可见附件; 附件服务与模型视觉支持在评估时校验, 与 feishu-image 同构。 */
  async image(agent: Agent, _commands: Commands, _trigger: Trigger, message: { id: string; text: string }, key: string, stateDir: string,
    signal: AbortSignal): Promise<ImageAttachmentRef> {
    if (!wecomThreadContext.images(message.text).includes(key)) throw new Error('Choose an image URL from this source message')
    const attachments = agent.ctx.get('attachments')
    if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted')
    const route = agent.session.requestHeader()?.config
    const provider = route?.provider ?? agent.options.provider
    const model = route?.model ?? agent.options.model
    const llm = agent.ctx.get('llm')
    if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved')
    const info = await llm.resolveModelInfo(provider, model, signal)
    if (!info.inputModalities?.includes('image')) throw new Error(`Model ${model} does not support image input; the image has not been inspected`)
    signal.throwIfAborted()
    const response = await fetch(key, { signal })
    if (!response.ok) throw new Error(`Image download failed: HTTP ${response.status}`)
    const mediaTypes: Record<string, ImageMediaType> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }
    const mediaType = mediaTypes[extname(new URL(key).pathname).toLowerCase()]
    if (!mediaType) throw new Error('The linked resource is not a supported PNG/JPEG/WebP/GIF image')
    const data = new Uint8Array(await response.arrayBuffer())
    if (data.byteLength > Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)) throw new Error('The image exceeds the deployment byte limit')
    signal.throwIfAborted()
    return attachments.saveImage({ data, mediaType, name: `wecom-${message.id}${extname(new URL(key).pathname) || '.png'}` })
  },
}

/** The KV reader the thread context uses; the plugin entry points it at the Source context (tests swap in their own). */
let historyReader: ((thread: string) => (ContextMessage & { root: string })[]) | undefined
export const provideHistoryReader = (reader: typeof historyReader): void => { historyReader = reader }

/** The stored history of one thread (`chatId:root`), for external readers and tests. */
export const historyOf = (ctx: SourceContext, thread: string): (ContextMessage & { root: string })[] => ctx.state.get(KV_THREAD(thread)) ?? []

// ---------- Ignore notices: tell the chat why a request was ignored, in the assessor's own words. ----------

/** Reason codes worth saying in the chat when a request is ignored, and how to say them; unknown codes stay silent. */
const NOTICE_TEXT: Record<string, string> = {
  senderNotMember: '你还不在这个来源的「能发起工作的发送者」名单里，让管理员把你的企微 id 加进去就可以下需求了。',
  noAdmissible: '这条消息里没有可执行的需求点，没有建单；有需要请直接说具体需求。',
  noRuleMatched: '这条消息没有匹配任何接单规则，没有建单。',
  directionUnsettled: '这条需求的方向或目标还不明确，先聊清楚再建单；可以直接补充说明。',
  observed: '已记录为观察（未建单）。',
  timeout: '这条的评估超时了，稍后再试一次或换个说法。',
}

/** The chat line for one ignored decision: the assessor's own words when it explained itself, else a code mapping. */
export function noticeText(reasons?: { code: string; values?: Record<string, string> }[]): string | undefined {
  for (const reason of reasons ?? []) {
    if (reason.code === 'said') { const text = (reason.values?.text ?? '').trim(); if (text) return text; continue }
    if (NOTICE_TEXT[reason.code]) return NOTICE_TEXT[reason.code]
  }
  return undefined
}

/** One evaluated decision, narrowed to what the notice needs. */
interface NoticeDecision { id: string; kind: string; triggerIds?: string[]; reason?: { code: string; values?: Record<string, string> }[] }

const NOTICE_ATTEMPTS = 15
const NOTICE_DELAY_MS = 10_000

/**
 * Watches one received trigger's eval and, when it ends ignored, tells the chat why. Decisions settle within
 * seconds (rule gates) or tens of seconds (an assessor pass), so the watch polls a few times and then gives up.
 * The push dedupes by decision id, so several triggers of one batched decision answer once.
 */
export async function watchDecision(trigger: Trigger, io: {
  lookup(threadKey: string): NoticeDecision[] | undefined
  push(message: OutboundMessage): Promise<unknown>
  repeat?(threadKey: string, text: string): boolean
  remember?(threadKey: string, text: string): void
  timer?(fn: () => void, ms: number): () => void
  attempts?: number
  delayMs?: number
}): Promise<void> {
  const channel = trigger.channel
  const threadKey = channel?.thread ?? ''
  if (!channel || !threadKey) return
  const delay = io.delayMs ?? NOTICE_DELAY_MS
  const sleep = (): Promise<void> => new Promise(resolve => {
    const clear = io.timer?.(() => resolve(), delay)
    if (!clear) setTimeout(resolve, delay)
  })
  for (let attempt = 0; attempt <= (io.attempts ?? NOTICE_ATTEMPTS); attempt++) {
    if (attempt) await sleep()
    const decision = io.lookup(threadKey)?.find(item => item.triggerIds?.includes(trigger.id))
    if (!decision) continue
    const text = decision.kind === 'unavailable' ? '评估服务暂时不可用，这条没有建单；稍后再试。'
      : decision.kind === 'ignore' ? noticeText(decision.reason) : undefined
    if (!text || io.repeat?.(threadKey, text)) return
    io.remember?.(threadKey, text)
    await io.push({ id: `notice:${decision.id}`, channel, text, kind: 'notice' }).catch(() => {})
    return
  }
}

/** The watcher wired by the plugin entry; `receiveWecom` hands each trigger over after its eval is scheduled. */
let decisionWatcher: ((trigger: Trigger) => void) | undefined
export const provideDecisionWatcher = (watcher: typeof decisionWatcher): void => { decisionWatcher = watcher }

// ---------- Outbound ----------

/** The transport the Channel sends through; the plugin entry points it at the live connection (tests swap in a stub). */
let outbound: ((chatId: string, content: string) => Promise<void>) | undefined
let sentIds: Set<string> | undefined
let persistSent: (() => void) | undefined
/** Supplies the outbound transport and its idempotency store; called by the plugin entry. */
export const provideOutbound = (send: typeof outbound, sent: Set<string>, persist: () => void): void => {
  outbound = send
  sentIds = sent
  persistSent = persist
}

/**
 * Pushes one reply to the chat of its Thread; a message id already pushed succeeds silently, so an Outbox retry
 * after a lost ack never posts twice. A failed send throws, which keeps the reply queued for the next pass.
 */
/** Guarantees the ticket reference reads 「工单编号 <id>」: relabels a trailing bare id, appends one when absent. */
export function withTicketLabel(text: string, ticketId?: string): string {
  const trimmed = (text ?? '').trimEnd()
  if (!ticketId || trimmed.includes('工单编号')) return trimmed
  if (trimmed.endsWith(ticketId)) return `${trimmed.slice(0, trimmed.length - ticketId.length).trimEnd()}\n工单编号 ${ticketId}`
  return `${trimmed}\n\n工单编号 ${ticketId}`
}

export async function sendWecom(_host: unknown, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const chatId = message.channel.address.chatid
  if (!chatId) throw new Error('Missing WeCom reply target')
  if (!outbound) throw new Error('The WeCom connection is offline')
  if (sentIds?.has(message.id)) return 'sent'
  await outbound(chatId, withTicketLabel(message.text, message.ticketId))
  sentIds?.add(message.id)
  persistSent?.()
  return 'sent'
}

// ---------- Source kind ----------

export const wecomKind: SourceKind<WecomConfig> = {
  kind: SOURCE,
  title: { zh: '企微机器人', en: 'WeCom bot' },
  description: {
    zh: '企业微信智能机器人（API 模式·长连接）：群里 @ 机器人或私聊它的消息进入 Trigger → 评估 → 工单，回复推回原会话。需要管理后台的 Bot ID 和 Secret。',
    en: 'The WeCom intelligent robot (API mode, long connection): messages that @ the bot in a group or chat it directly enter Trigger → Eval → Ticket; replies are pushed back to the chat. Needs the Bot ID and Secret from the admin console.' },
  schema: ConfigSchema,
  fields: [
    { key: 'botId', type: 'text', label: { zh: 'Bot ID', en: 'Bot ID' }, hint: { zh: '企微管理后台 → 智能机器人 → API 配置 里的 Bot ID（aib_ 开头）。', en: 'The Bot ID (starting with aib_) from the admin console → intelligent robot → API configuration.' } },
    { key: 'secret', type: 'text', label: { zh: 'Secret', en: 'Secret' }, hint: { zh: '同一页的机器人 Secret；保存后 dsh-superagent 以它建立长连接。', en: 'The robot Secret on the same page; dsh-superagent opens its long connection with it once saved.' } },
    { key: 'directMessages', type: 'switch', label: { zh: '接收私聊', en: 'Direct messages' } },
    { key: 'ackReply', type: 'text', label: { zh: '收到回复', en: 'Acknowledgement' }, advanced: true,
      hint: { zh: '每条收到的消息立即回一句话（比如“已收到，处理中”）；留空则保持安静，直到智能体真正作答。', en: 'A line sent immediately for every received message (such as "received, working"); leave empty to stay silent until the agent answers.' } },
    { key: 'topicIdleMinutes', type: 'number', advanced: true, min: 1, max: 1440, label: { zh: '话题延续 / 分钟', en: 'Topic window / minutes' },
      hint: { zh: '群里连续消息归入同一话题（同一工单）的时长；发“/新需求”可随时开新话题。', en: 'How long consecutive messages of a chat join one topic (one ticket); "/新需求" starts a new one any time.' } },
    { key: 'historyPerThread', type: 'number', advanced: true, min: 10, max: 500, label: { zh: '线程保留消息数', en: 'Messages kept per thread' } },
    { key: 'heartbeatSeconds', type: 'number', advanced: true, min: 5, max: 300, label: { zh: '心跳间隔 / 秒', en: 'Keepalive interval / seconds' } },
    { key: 'capabilityReply', type: 'text', label: { zh: '能力介绍回复', en: 'Capability introduction' }, advanced: true,
      hint: { zh: '有人问“你能做什么”时回复的能力清单；留空用内置清单。', en: 'The capability list replied when someone asks what the bot can do; empty uses the built-in list.' } },
  ],
  health: [SOURCE],
  scope({ meta }, config): ScopeResult {
    if (meta.chatType === 'single') return config.directMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'direct_messages_off' }
    return { listened: true, observed: false, row: 'group' }
  },
  // Every chat the Source received a message from may receive replies; whose messages enter the domain is the Policy's admission.
  channel: {
    send: sendWecom,
    link: address => ({ url: '', label: { zh: `会话 ${address.chatid}`, en: `Chat ${address.chatid}` } }),
  },
  threadContext: wecomThreadContext,
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的发送者', en: 'Senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '企微 userid', en: 'WeCom userid' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单内的人在群里 @ 机器人或私聊机器人，总是明确的请求，不需要配置。', en: 'Someone on the list who @-mentions the bot in a group or chats it directly always makes an explicit request; that needs no setting.' },
    rows: () => [
      { id: 'direct', label: { zh: '私聊', en: 'Direct messages' }, note: { zh: '私聊机器人的消息', en: 'Messages to the bot directly' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
      { id: 'group', label: { zh: '群聊 @', en: 'Group @' }, note: { zh: '群里 @ 机器人的消息', en: 'Messages that @ the bot in a group' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
    ],
  },
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_WECOM_CHAT', description: {
      zh: '接下工单的企微会话 ID；工单不是从这个来源来的时为空',
      en: 'The WeCom chat id that started the ticket; empty when the ticket did not start on this Source' } }],
    values: ({ trigger }) => ({ DSH_SUPERAGENT_WECOM_CHAT: trigger?.source === SOURCE ? String(trigger.meta.chatId ?? '') : '' }),
  },
}

// ---------- Message handling ----------

/** One received message: topic selection, Trigger, history, and the optional one-shot acknowledgement. */
/** Asks about the bot's own capabilities; short lines so a requirement mentioning a capability is not caught. */
export const CAPABILITY_PATTERN = /(你|机器人|您).{0,3}(能|会)(干|做)(些?什[么嘛]|啥|嘛)|(怎么|如何)(用|使用)(你|机器人)|^(hi|hello|你好|您好|在吗|帮助|help)[！!~。?？]*$/i

/** The built-in capability list, formatted for the WeCom Markdown reply rules. */
export const CAPABILITY_REPLY = `我是数据需求助手，能接这些数据需求（直接把需求发我就行）：

**1. 问题排查** — 字段异常、口径不一致、结果对不上（说清表名、字段、现象、正确预期）
**2. 迭代表** — 已有表加字段、改逻辑、补口径（说清目标表、变更字段、迭代逻辑）
**3. 新建表** — 字段清单整理成新表
**4. 取数与口径对齐** — 取数 SQL、字段映射
**5. 血缘追溯** — 查上游、还原字段来源
**6. 表验收** — 验收 SQL、数据质量校验
**7. SQL 精简** — 只保留指定字段
**8. 业务变更影响盘点** — 系统改造对某空间下 Hive 表的影响
**9. 字段口径/枚举含义** — 枚举值、字段含义

信息不全我会追问；30 分钟内连续的消息算同一个需求（追问和补充信息不用重新开需求），发「/新需求」随时开新需求。`

export async function receiveWecom(ctx: SourceContext, config: WecomConfig, message: WecomMessage, now = new Date().toISOString()): Promise<string | undefined> {
  if (message.chatType === 'single' && !config.directMessages) return undefined
  // 裸 /新需求 没有内容: 先占住新话题根, 秒回引导, 不送评估建空单。
  if ([NEW_TOPIC_PREFIX, '新需求', '新需求：', '新需求:'].includes(message.text.trim())) {
    const topicKey = KV_TOPIC(message.chatId)
    ctx.state.set(topicKey, { root: message.msgId, at: now })
    return '想开新需求，把内容一起发就好：例如「/新需求 给 rpt.xxx_da 表增加 xx 字段」。也可以现在直接把需求描述发出来。'
  }
  // Non-text messages carry nothing the checklist can use; say so instead of forwarding an empty requirement to Eval.
  if (message.msgType !== 'text' && !message.text) return '没拿到这条消息里的图片或文件链接；请把文档/图片链接直接贴出来，或用文字描述需求。'
  const raw = message.text.trim()
  // A question about the bot's own capabilities needs no ticket and no eval: answer straight from the list.
  if (raw.length <= 40 && CAPABILITY_PATTERN.test(raw)) {
    await appendHistory(ctx, config, `${message.chatId}:${message.msgId}`,
      { id: message.msgId, from: message.userId || message.chatId, at: message.at, text: raw, root: message.msgId })
    return config.capabilityReply || CAPABILITY_REPLY
  }
  const { text, fresh } = stripNewTopic(message.text)
  const topicKey = KV_TOPIC(message.chatId)
  const root = topicOf(message, fresh, ctx.state.get(topicKey), config.topicIdleMinutes, new Date(now).getTime())
  ctx.state.set(topicKey, { root, at: now })
  const trigger = wecomTrigger({ ...message, text: fresh ? `【新需求】${text}` : text }, root)
  await ctx.receive(trigger)
  await appendHistory(ctx, config, `${message.chatId}:${root}`, { id: message.msgId, from: message.userId || message.chatId, at: message.at, text, root })
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), {
    label: message.chatType === 'single' ? `${message.userId} (私聊)` : message.chatId,
    facts: { chat: { label: { zh: '会话', en: 'Chat' }, value: message.chatId } } })
  decisionWatcher?.(trigger)
  return config.ackReply || undefined
}

const CONNECT_FAILURES = 3
/** How often the Source loop rereads its settings, while it waits and while a connection serves, in milliseconds. */
const RECHECK_MS = 10_000
/** What a running connection is bound to; a change to it means a new connection. */
const boundTo = (config: WecomConfig): string => JSON.stringify([config.botId, config.secret, config.heartbeatSeconds])

/** Serves one connection under `config` until it is stopped: by the plugin's shutdown, or by a settings change the reread finds. */
async function runConnection(ctx: SourceContext, config: WecomConfig, signal: AbortSignal, options: { recheckMs: number; factory?: () => WecomSocket }): Promise<void> {
  const sent = new Set(ctx.state.get(KV_SENT) ?? [])
  const persist = (): void => { ctx.state.set(KV_SENT, [...sent].slice(-500)) }
  // Reconnect loops report through onState: three consecutive failures need a person; a fresh connect clears them.
  let failures = 0
  // Each message is handled by the settings as they are then, so a change to the other fields needs no new connection.
  const current = (): WecomConfig => ctx.config<WecomConfig>(SOURCE) ?? config
  const connection = new WecomConnection({ botId: config.botId, secret: config.secret, heartbeatSeconds: config.heartbeatSeconds, factory: options.factory },
    message => receiveWecom(ctx, current(), message),
    (state, detail) => {
      if (state === 'ready') { failures = 0; ctx.report(SOURCE, { state: 'ready', detail: 'connected', at: new Date().toISOString() }); return }
      failures += 1
      if (failures >= CONNECT_FAILURES) ctx.report(SOURCE, health('error', 'wecomConnectFailures', { count: String(failures), error: detail }))
    })
  provideOutbound((chatId, content) => connection.send(chatId, content), sent, persist)
  provideHistoryReader(thread => ctx.state.get(KV_THREAD(thread)) ?? [])
  const stop = (): void => connection.stop()
  // New credentials or keepalive interval, or a Source turned off: this connection no longer serves the settings.
  const recheck = setInterval(() => { const latest = ctx.config<WecomConfig>(SOURCE); if (!latest || boundTo(latest) !== boundTo(config)) stop() }, options.recheckMs)
  signal.addEventListener('abort', stop, { once: true })
  if (signal.aborted) stop()
  try { await connection.run() }
  finally { clearInterval(recheck); signal.removeEventListener('abort', stop) }
}

/**
 * The WeCom loop: opens the long connection, serves callbacks into the Engine, and reports its health.
 * A Source that is off or has no credentials is waited for rather than left, so turning it back on or saving its
 * credentials needs no application restart: the loop rereads its settings every `RECHECK_MS`.
 */
export async function runWecom(ctx: SourceContext, signal: AbortSignal, options: { recheckMs?: number; factory?: () => WecomSocket } = {}): Promise<void> {
  await ctx.ready
  if (!ctx.configured()) { ctx.report(SOURCE, health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<WecomConfig>(SOURCE)
    if (!config) ctx.report(SOURCE, health('paused', 'sourceOff'))
    else if (!config.botId || !config.secret) ctx.report(SOURCE, health('paused', 'wecomSecretUnset'))
    else { await runConnection(ctx, config, signal, { recheckMs: options.recheckMs ?? RECHECK_MS, factory: options.factory }); continue }
    await delay(options.recheckMs ?? RECHECK_MS, undefined, { signal }).catch(() => {})
  }
}

export const name = 'dsh-superagent-wecom'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(wecomKind), 'wecom: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, wecomKind)
    const controller = new AbortController()
    const running = runWecom(source, controller.signal)
      .catch((error: unknown) => { source.report(SOURCE, { state: 'error', detail: String(error), at: new Date().toISOString() }) })
    return async () => { controller.abort(); await running }
  })
  ctx.effect(() => {
    // Ignored requests answer their chat with the decision's own reason; the orchestrator service is the Runtime,
    // whose store serves decisions by thread. The anti-repeat map damps repeated rule-code lines.
    const timers = new Set<NodeJS.Timeout>()
    const last = new Map<string, { text: string; at: number }>()
    provideDecisionWatcher(trigger => void watchDecision(trigger, {
      lookup: key => (ctx.orchestrator as unknown as { store?: { decisions: { byThread(key: string): NoticeDecision[] } } }).store?.decisions.byThread(key),
      push: message => sendWecom(undefined, message),
      repeat: (key, text) => {
        const prev = last.get(key)
        return !!prev && prev.text === text && Date.now() - prev.at < 10 * 60_000
      },
      remember: (key, text) => { last.set(key, { text, at: Date.now() }) },
      timer: (fn, ms) => { const timer = setTimeout(fn, ms); timers.add(timer); return () => { timers.delete(timer); clearTimeout(timer) } },
    }))
    return () => { for (const timer of timers) clearTimeout(timer) }
  })
}
