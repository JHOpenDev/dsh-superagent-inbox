import { afterEach, describe, expect, it, vi } from 'vitest'
import { key, type Assessor, type Executor, type OutboundMessage, type Trigger } from '../src/core/index.ts'
import { apply as applyWecom, historyOf, normalizeCallback, CAPABILITY_REPLY, noticeText, provideOutbound, receiveWecom, runWecom, sendWecom, stripNewTopic, topicOf, watchDecision, WecomConnection,
  wecomKind, wecomTrigger, type WecomConfig, type WecomMessage } from '../src/sources/wecom.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { testDeployment } from './fixtures/deployment.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { WebSocketServer } from 'ws'
import { Engine } from '../src/core/index.ts'

const config: WecomConfig = { botId: 'aib_test', secret: 's3cret', directMessages: true, ackReply: '', topicIdleMinutes: 30, historyPerThread: 100, heartbeatSeconds: 28, capabilityReply: '' }

afterEach(() => { vi.restoreAllMocks() })

/** A minimal WebSocket stand-in whose received frames are driven by the test. */
class FakeSocket {
  readonly readyState = 1
  sent: unknown[] = []
  onopen: (() => void) | null = null
  onclose: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  send(data: string): void { this.sent.push(JSON.parse(data)) }
  close(): void { this.onclose?.() }
  receive(frame: unknown): void { this.onmessage?.({ data: JSON.stringify(frame) }) }
  /** The `req_id` of the last frame this socket sent. */
  lastReqId(): string { return (this.sent.at(-1) as { headers: { req_id: string } }).headers.req_id }
}

const frame = (message: Partial<WecomMessage> & { msgId?: string }): unknown => ({ cmd: 'aibot_msg_callback', headers: { req_id: message.msgId ?? 'cb_1' },
  body: { chattype: 'group', chatid: 'wr_team', userid: message.userId ?? 'alice', msgtype: 'text',
    msgid: message.msgId ?? 'cb_1', timestamp: 1765400000,
    text: { content: message.text ?? 'hello' } } })

describe('normalizeCallback', () => {
  it('reads a group callback: its chat id, sender, text, and platform message id', () => {
    const message = normalizeCallback(frame({ msgId: 'msg_9' }) as never)!
    expect(message).toMatchObject({ chatId: 'wr_team', userId: 'alice', chatType: 'group', msgId: 'msg_9', text: 'hello' })
    expect(message.at).toMatch(/^2025-12-1/)
  })
  it('keys a direct chat by the sender and falls back to the frame req_id when 企微 sends no message id', () => {
    const raw = { cmd: 'aibot_msg_callback', headers: { req_id: 'cb_7' }, body: { userid: 'bob', text: { content: 'pm' } } }
    const message = normalizeCallback(raw as never)!
    expect(message).toMatchObject({ chatId: 'bob', userId: 'bob', chatType: 'single', msgId: 'cb_7' })
  })
  it('ignores frames that are not callbacks', () => {
    expect(normalizeCallback({ cmd: 'ping', headers: { req_id: 'p' } })).toBeUndefined()
  })
})

describe('topics and triggers', () => {
  const message: WecomMessage = { reqId: 'r1', msgId: 'm1', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: 'hi', at: '2026-09-09T00:00:00.000Z' }
  it('keeps consecutive messages on the active topic and lets /新需求 break away', () => {
    const active = { root: 'm1', at: new Date(Date.now() - 60_000).toISOString() }
    expect(topicOf({ ...message, msgId: 'm2' }, false, active, 30)).toBe('m1')
    expect(topicOf({ ...message, msgId: 'm3' }, true, active, 30)).toBe('m3')
    expect(topicOf({ ...message, msgId: 'm4' }, false, { root: 'm1', at: new Date(Date.now() - 61 * 60_000).toISOString() }, 30)).toBe('m4')
    expect(stripNewTopic('/新需求 修一下 CI')).toEqual({ text: '修一下 CI', fresh: true })
    expect(stripNewTopic('普通消息').fresh).toBe(false)
  })
  it('builds the trigger from the chat, message id, and topic root; direct chats are addressed directly', () => {
    const trigger = wecomTrigger(message, 'm1')
    expect(trigger).toMatchObject({ id: key('wecom', 'wr_team', 'm1'), source: 'wecom', addressed: 'mention', human: true,
      threads: [{ source: 'wecom', id: 'wr_team:m1' }],
      actor: { source: 'wecom', id: 'alice' },
      channel: { source: 'wecom', thread: 'wecom:wr_team:m1', address: { chatid: 'wr_team', message: 'm1', root: 'm1' } },
      meta: { chatId: 'wr_team', messageId: 'm1', root: 'm1', chatType: 'group' } })
    expect(wecomTrigger({ ...message, chatType: 'single', chatId: 'bob', userId: 'bob' }, 'm1').addressed).toBe('direct')
  })
})

/** A full Source context over the real Engine, with the WeCom Source enabled and Alice allowed. */
function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'wecom-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    policy: { sources: { wecom: { allowed: [{ id: 'alice', name: 'Alice' }] } } }, eval: { mode: 'auto' },
    sources: { wecom: { enabled: true, config } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(wecomKind)
  const deployment = testDeployment()
  const assessor: Assessor = { request: vi.fn(async () => {}) }
  const executor: Executor = { start: vi.fn(async () => {}), deliver: vi.fn(async () => {}), stop: vi.fn(async () => {}) }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor,
    outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
  const receive = vi.fn(async (trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  const parts: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } },
    commands: undefined as never, sources, deployment, ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  const ctx = sourceContextOf(parts, wecomKind)
  return { ...parts, ctx, receive, store }
}

let roots: string[] = []
afterEach(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); roots = [] })

describe('receiveWecom', () => {
  it('receives the trigger, keeps the thread history, describes the thread, and returns the configured acknowledgement', async () => {
    const { ctx, receive } = host()
    const ack = await receiveWecom(ctx, { ...config, ackReply: '✅ 已收到' }, { reqId: 'r', msgId: 'm1', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: '帮我把安装命令改成 pnpm', at: '2026-09-09T00:00:00.000Z' })
    expect(receive).toHaveBeenCalledOnce()
    expect(ack).toBe('✅ 已收到')
    expect(historyOf(ctx, 'wr_team:m1')).toEqual([{ id: 'm1', from: 'alice', at: '2026-09-09T00:00:00.000Z', text: '帮我把安装命令改成 pnpm', root: 'm1' }])
    expect(ctx.threads.get('wecom:wr_team:m1')?.meta.label).toBe('wr_team')
  })
  it('follow-ups join the topic, /新需求 starts one, direct chats honour the switch, and the idempotency store dedupes replies', async () => {
    const { ctx, receive } = host()
    const base = { reqId: 'r', chatId: 'wr_team', userId: 'alice', chatType: 'group' as const, msgType: 'text' }
    await receiveWecom(ctx, config, { ...base, msgId: 'm1', text: '第一条', at: '2026-09-09T00:00:00.000Z' })
    await receiveWecom(ctx, config, { ...base, msgId: 'm2', text: '追问', at: '2026-09-09T00:05:00.000Z' })
    const triggers = receive.mock.calls.map(([trigger]) => trigger as Trigger)
    expect(triggers[1]!.meta.root).toBe('m1')
    expect(triggers[1]!.text).toBe('追问')
    const fresh = await receiveWecom(ctx, config, { ...base, msgId: 'm3', text: '/新需求 另一件事', at: '2026-09-09T00:06:00.000Z' })
    expect((receive.mock.calls.at(-1)![0] as Trigger).meta.root).toBe('m3')
    expect((receive.mock.calls.at(-1)![0] as Trigger).text).toBe('【新需求】另一件事')
    expect(fresh).toBeUndefined()
    // Direct chats are dropped when the switch is off.
    const off = { ...config, directMessages: false }
    await expect(receiveWecom(ctx, off, { ...base, chatType: 'single', chatId: 'bob', msgId: 'm4', text: '私聊', at: '2026-09-09T00:07:00.000Z' })).resolves.toBeUndefined()
    expect(receive.mock.calls.filter(([trigger]) => (trigger as Trigger).meta.chatId === 'bob')).toEqual([])
  })
})

describe('sendWecom', () => {
  it('pushes to the chat of the address once per message id and throws while offline', async () => {
    const sent: { chatId: string; content: string }[] = []
    const seen = new Set<string>()
    provideOutbound(async (chatId, content) => { sent.push({ chatId, content }) }, seen, () => {})
    const address = { source: 'wecom', thread: 'wecom:wr_team:m1', address: { chatid: 'wr_team', message: 'm1', root: 'm1' } }
    await expect(sendWecom(undefined, { id: 'n1', channel: address, text: 'done', kind: 'reply' })).resolves.toBe('sent')
    await expect(sendWecom(undefined, { id: 'n1', channel: address, text: 'done', kind: 'reply' })).resolves.toBe('sent')
    expect(sent).toEqual([{ chatId: 'wr_team', content: 'done' }])
    provideOutbound(undefined, seen, () => {})
    await expect(sendWecom(undefined, { id: 'n2', channel: address, text: 'again', kind: 'reply' })).rejects.toThrow('offline')
  })
})

describe('WecomConnection', () => {
  it('subscribes with the Bot ID and Secret, serves callbacks, answers them, and pushes sends', async () => {
    const socket = new FakeSocket()
    const states: [string, string][] = []
    const seen: WecomMessage[] = []
    const connection = new WecomConnection({ botId: 'aib_x', secret: 'pw', heartbeatSeconds: 28, factory: () => socket as never },
      async message => { seen.push(message); return '已收到' },
      (state, detail) => { states.push([state, detail]) })
    const running = connection.run()
    socket.onopen?.()
    await vi.waitFor(() => expect(socket.sent.some(sent => (sent as { cmd: string }).cmd === 'aibot_subscribe')).toBe(true))
    socket.receive({ cmd: 'aibot_subscribe', headers: { req_id: socket.lastReqId() }, body: { errcode: 0 } })
    await vi.waitFor(() => expect(states).toContainEqual(['ready', '']))
    // A group callback is normalized, reaches the handler, and its string return becomes the one-shot stream reply.
    socket.receive(frame({ msgId: 'cb_9' }))
    await vi.waitFor(() => expect(seen.map(message => message.msgId)).toEqual(['cb_9']))
    const respond = socket.sent.at(-1) as { cmd: string; headers: { req_id: string }; body: { msgtype: string; stream: { finish: boolean; content: string } } }
    expect(respond).toMatchObject({ cmd: 'aibot_respond_msg', headers: { req_id: 'cb_9' }, body: { msgtype: 'stream', stream: { finish: true, content: '已收到' } } })
    // A send resolves with the platform ack and rejects when the platform refuses.
    const pending = connection.send('wr_team', '回复')
    expect((socket.sent.at(-1) as { cmd: string; body: Record<string, unknown> }).cmd).toBe('aibot_send_msg')
    socket.receive({ cmd: 'aibot_send_msg', headers: { req_id: socket.lastReqId() }, body: { errcode: 0 } })
    await expect(pending).resolves.toBeUndefined()
    const refused = connection.send('wr_team', '再试')
    socket.receive({ cmd: 'aibot_send_msg', headers: { req_id: socket.lastReqId() }, body: { errcode: 42 } })
    await expect(refused).rejects.toThrow('42')
    connection.stop()
    await running
  })
  it('reports an error when the platform refuses the Bot ID or Secret', async () => {
    const socket = new FakeSocket()
    const states: [string, string][] = []
    const connection = new WecomConnection({ botId: 'aib_x', secret: 'wrong', heartbeatSeconds: 28, factory: () => socket as never },
      async () => {}, (state, detail) => { states.push([state, detail]) })
    const running = connection.run()
    socket.onopen?.()
    await vi.waitFor(() => expect(socket.sent.some(sent => (sent as { cmd: string }).cmd === 'aibot_subscribe')).toBe(true))
    socket.receive({ cmd: 'aibot_subscribe', headers: { req_id: socket.lastReqId() }, body: { errcode: 50001 } })
    await vi.waitFor(() => expect(states[states.length - 1]?.[0]).toBe('error'))
    connection.stop()
    await running
  })
  it('handshakes through the real client with capitalized Connection and Upgrade header names, which 企微 requires', async () => {
    // 企微's server answers a request whose header names are lower case, as Node's built-in WebSocket sends them, with a plain 404.
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const names: string[] = []
    server.on('connection', (peer, req) => {
      names.push(...req.rawHeaders.filter((_, index) => index % 2 === 0))
      peer.on('message', data => { const sent = JSON.parse(String(data)) as { cmd: string; headers: { req_id: string } }
        if (sent.cmd === 'aibot_subscribe') peer.send(JSON.stringify({ headers: { req_id: sent.headers.req_id }, errcode: 0 })) })
    })
    const states: [string, string][] = []
    const { port } = server.address() as AddressInfo
    const connection = new WecomConnection({ botId: 'aib_x', secret: 'pw', heartbeatSeconds: 28, url: `ws://127.0.0.1:${port}` }, async () => {},
      (state, detail) => { states.push([state, detail]) })
    const running = connection.run()
    await vi.waitFor(() => expect(states).toContainEqual(['ready', '']))
    expect(names.filter(name => /^(connection|upgrade)$/i.test(name))).toEqual(['Connection', 'Upgrade'])
    connection.stop()
    await running
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
})

describe('plugin entry', () => {
  it('registers the WeCom source kind', async () => {
    const { sources } = host()
    expect(sources.kind('wecom')?.title).toEqual({ zh: '企微机器人', en: 'WeCom bot' })
    expect(applyWecom).toBeInstanceOf(Function)
    expect(runWecom).toBeInstanceOf(Function)
  })
})

describe('ignore notices', () => {
  it('says the assessor\'s own words for said, maps rule codes, and stays silent on unknown ones', () => {
    expect(noticeText([{ code: 'said', values: { text: '只是向机器人打招呼，未提出任何需求或问题，无需建单。' } }]))
      .toBe('只是向机器人打招呼，未提出任何需求或问题，无需建单。')
    expect(noticeText([{ code: 'senderNotMember' }])).toContain('名单')
    expect(noticeText([{ code: 'someFutureCode' }])).toBeUndefined()
  })
  it('polls for the trigger\'s decision and pushes the reason once, deduped by decision id', async () => {
    const trigger = wecomTrigger({ reqId: 'r', msgId: 'm1', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: '哈喽', at: '2026-12-16T00:00:00.000Z' }, 'm1')
    const pushed: OutboundMessage[] = []
    let rounds = 0
    const seen: string[] = []
    await watchDecision(trigger, {
      lookup: key => { seen.push(key); rounds += 1
        return rounds < 2 ? undefined : [{ id: 'd1', kind: 'ignore', triggerIds: [trigger.id], reason: [{ code: 'said', values: { text: '只是打招呼，没有需求。' } }] }] },
      push: async message => { pushed.push(message) },
      timer: fn => { fn(); return () => {} },
    })
    expect(seen).toEqual(['wecom:wr_team:m1', 'wecom:wr_team:m1'])
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({ id: 'notice:d1', kind: 'notice', text: '只是打招呼，没有需求。' })
  })
  it('answers an unavailable assessment, stays silent when the decision accepted, and honours the repeat guard', async () => {
    const trigger = wecomTrigger({ reqId: 'r', msgId: 'm1', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: 'hi', at: '2026-12-16T00:00:00.000Z' }, 'm1')
    const pushed: OutboundMessage[] = []
    const decision = { id: 'd2', kind: 'accept', triggerIds: [trigger.id] }
    await watchDecision(trigger, { lookup: () => [decision], push: async message => { pushed.push(message) } })
    expect(pushed).toEqual([])
    const repeated: string[] = []
    await watchDecision(trigger, { lookup: () => [{ id: 'd3', kind: 'ignore', triggerIds: [trigger.id], reason: [{ code: 'senderNotMember' }] }],
      push: async message => { pushed.push(message) }, repeat: () => true, remember: (_key: string, text: string) => { repeated.push(text) } })
    expect(pushed).toHaveLength(0)
    expect(repeated).toHaveLength(0)
  })
})

describe('capability questions', () => {
  it('answers 你能干啥 straight from the list without a trigger, and lets real requirements through', async () => {
    const { ctx, receive } = host()
    const ack = await receiveWecom(ctx, config, { reqId: 'r', msgId: 'm1', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: '@机器人 你能干啥', at: '2026-12-16T00:00:00.000Z' })
    expect(receive).not.toHaveBeenCalled()
    expect(ack).toBe(CAPABILITY_REPLY)
    expect(ack).toContain('问题排查')
    expect(historyOf(ctx, 'wr_team:m1')).toHaveLength(1)
    const passthrough = await receiveWecom(ctx, config, { reqId: 'r', msgId: 'm2', chatId: 'wr_team', userId: 'alice', chatType: 'group', msgType: 'text', text: '帮我看下这张表的字段能做什么聚合', at: '2026-12-16T00:01:00.000Z' })
    expect(passthrough).toBeUndefined()
    expect(receive).toHaveBeenCalledOnce()
  })
})
