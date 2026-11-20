/** Resilience: the startup race against model adapter registration, stale notifications for stopped tickets, the stall watchdog, and stop propagation from a worker's Session. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { adapterReady, waitForAdapters } from '../src/app/llm-readiness.ts'
import { Commands } from '../src/infra/commands.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

/** A minimal Cordis-like host whose LLM service lists `registered` provider adapters and fires `llm/adapters-updated`. */
function llmHost(registered: string[]) {
  const listeners = new Set<() => void>()
  const ctx = {
    llm: { listProviders: () => registered.map(id => ({ id, name: id })) },
    on: (_event: string, listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  } as unknown as Context
  return { ctx, fire: () => { for (const listener of [...listeners]) listener() } }
}

describe('llm-readiness', () => {
  it('reads adapter readiness per provider, and for any provider with the default model', () => {
    const { ctx } = llmHost(['kimi-coding'])
    expect(adapterReady(ctx, 'kimi-coding')).toBe(true)
    expect(adapterReady(ctx, 'other')).toBe(false)
    expect(adapterReady(ctx, undefined)).toBe(true)
    expect(adapterReady(llmHost([]).ctx, undefined)).toBe(false)
  })
  it('reads a host without an adapter listing as ready', () => {
    expect(adapterReady({ llm: {} } as unknown as Context, 'kimi-coding')).toBe(true)
  })
  it('waits for adapters only until they register', async () => {
    const registered: string[] = []
    const { ctx, fire } = llmHost(registered)
    let resolved = false
    const pending = waitForAdapters(ctx, ['kimi-coding'], 10_000).then(() => { resolved = true })
    await Promise.resolve()
    expect(resolved).toBe(false)
    registered.push('kimi-coding')
    fire()
    await pending
    expect(resolved).toBe(true)
  })
  it('stops waiting on its timeout', async () => {
    const started = Date.now()
    await waitForAdapters(llmHost([]).ctx, ['kimi-coding'], 20)
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('resilience', () => {
  let h: Host
  beforeEach(async () => { h = await startRuntime() })
  afterEach(async () => { await h.stop() })
  const acceptedTicket = (trigger = feishu('1', '@bot 修一下回归')) => h.acceptedTicket(trigger)
  /** The Executor's white-box surface these tests drive. */
  const executor = () => h.runtime.executor as unknown as { sweep(): void; cancelWorkerTurn(agent: unknown, keepInbox: boolean): void }
  /** A worker agent's Session, which the fixture's agent type does not name. */
  const sessionOf = (sessionId: string) => (h.agents.get(sessionId) as unknown as { session: unknown }).session
  /** A person's stop in the worker's Session view, as DSH reports the aborted turn. */
  const emitTurnEnd = (sessionId: string, turn: number) => h.ctx.emit('session/event', sessionOf(sessionId) as never,
    { type: 'turn/end', data: { turn, reason: { kind: 'aborted', reason: { kind: 'user' } } } } as never)

  it('holds a launch whose model provider has no adapter yet, and launches once one registers', async () => {
    const registered: string[] = []
    const llm = (h.ctx as unknown as { llm: { listProviders?: () => { id: string; name: string }[] } }).llm
    llm.listProviders = () => registered.map(id => ({ id, name: id }))
    const settings = h.runtime.store.settings()
    h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, model: { provider: 'kimi-coding', model: 'k3' } } })
    const { ticket, sessionId } = await acceptedTicket()
    await h.runtime.idle()
    // The launch is held, not failed: no worker Session exists and the ticket shows no failure.
    expect(h.agents.has(sessionId)).toBe(false)
    expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report).toBeUndefined()
    registered.push('kimi-coding')
    await vi.waitFor(() => expect(h.agents.has(sessionId)).toBe(true), { timeout: 10_000, interval: 100 })
    // The held launch's retry backoff is 5 seconds.
  }, 15_000)

  it('drops worker report relays for a ticket a person stopped, and still relays a live ticket\'s report', async () => {
    const stopped = await acceptedTicket()
    const live = await acceptedTicket(feishu('2', '@bot 再修一个'))
    h.deliveries.mockClear()
    const text = (id: string) => JSON.stringify({ kind: 'worker_report', ticket: { id }, state: 'failed', summary: 'old failure' })
    h.runtime.sessions.relay('report:queued-before-stop', text(stopped.ticket.id))
    h.runtime.engine.stopTicket(stopped.ticket.id)
    h.runtime.sessions.relay('report:queued-after-stop', text(stopped.ticket.id))
    h.runtime.sessions.relay('report:live', text(live.ticket.id))
    await h.runtime.effects.idle('relay')
    const reports = h.relays(h.runtime.masterId).filter(item => item.kind === 'worker_report')
    expect(reports.map(item => (item.ticket as { id: string }).id)).toEqual([live.ticket.id])
  })

  it('sweeps stale report relays out of the main Session\'s inbox', async () => {
    const { ticket } = await acceptedTicket()
    h.runtime.engine.stopTicket(ticket.id)
    const master = h.agents.get(h.runtime.masterId)!
    const message = (id: string, text: string) => ({ id, role: 'user', content: [{ type: 'text', text }],
      source: { kind: 'dsh-superagent', form: 'relay' } }) as unknown as UserMessage
    master.inbox.nextTurn.push(message('stale', JSON.stringify({ kind: 'worker_report', ticket: { id: ticket.id }, state: 'failed', summary: 'old' })),
      message('fresh', JSON.stringify({ kind: 'follow_up', trigger_id: 't1' })))
    h.runtime.sessions.dropStaleRelays()
    expect(master.inbox.nextTurn.map(item => item.id)).toEqual(['fresh'])
  })

  it('withdraws a pending reply for a ticket a person stopped instead of sending it late', async () => {
    const { ticket, trigger } = await acceptedTicket()
    const lark = vi.mocked(Commands.prototype.lark)
    lark.mockClear()
    h.runtime.outbox.send({ id: 'late-reply', channel: trigger.channel!, text: '迟到的结果', kind: 'reply', ticketId: ticket.id })
    h.runtime.engine.stopTicket(ticket.id)
    await h.runtime.sendReplies()
    expect(h.runtime.outbox.status('late-reply')).toBeUndefined()
    expect(JSON.stringify(lark.mock.calls)).not.toContain('迟到的结果')
  })

  it('stops the ticket when a person aborts the worker\'s turn from its Session', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const agent = h.agents.get(sessionId)!
    expect(agent.status).toBe('running')
    emitTurnEnd(sessionId, 1)
    const ended = h.runtime.store.tickets.get(ticket.id)!
    expect([ended.ended?.by, ended.ended?.outcome]).toEqual(['human', 'stopped'])
  })

  it('ends an aborted turn normally when the Executor cancelled it or a person started it', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const agent = h.agents.get(sessionId)!
    // A turn the Executor cancelled itself, such as on a restart or a ticket stop.
    executor().cancelWorkerTurn(agent, false)
    emitTurnEnd(sessionId, 1)
    expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
    // A turn a person started by typing in the worker's Session.
    h.ctx.emit('agent/inbox/claimed', { agent, message: { id: 'm1', role: 'user', content: [], source: { kind: 'user' } } } as never)
    emitTurnEnd(sessionId, 2)
    expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
    // A turn that completed is no stop either.
    h.ctx.emit('session/event', sessionOf(sessionId) as never, { type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } } as never)
    expect(h.runtime.store.tickets.get(ticket.id)!.ended).toBeUndefined()
  })

  it('fails an assignment whose idle worker shows no Session activity past the silence limit', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    h.agents.get(sessionId)!.status = 'idle'
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 16 * 60_000 })
    try {
      executor().sweep()
      await new Promise(resolve => setImmediate(resolve))
    } finally { vi.useRealTimers() }
    const report = h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report
    expect([report?.state, report?.summary]).toEqual(['failed', expect.stringContaining('stalled')])
  })

  it('cancels and fails a worker turn that makes no progress past the progress limit', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const agent = h.agents.get(sessionId)!
    expect(agent.status).toBe('running')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 31 * 60_000 })
    try {
      executor().sweep()
      await new Promise(resolve => setImmediate(resolve))
    } finally { vi.useRealTimers() }
    const report = h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report
    expect(report?.state).toBe('failed')
    expect(report?.summary).toContain('no progress')
    expect(agent.cancel).toHaveBeenCalled()
  })

  it('leaves a handed-off or answered worker alone in the stall sweep', async () => {
    const { ticket, sessionId } = await acceptedTicket()
    const agent = h.agents.get(sessionId)!
    agent.status = 'idle'
    // A waiting report is a handoff, not a stall, however old.
    const stored = h.runtime.store.tickets.get(ticket.id)!
    const assignment = stored.assignments.at(-1)!
    assignment.report = { state: 'waiting', summary: 'turn ended', at: new Date().toISOString() }
    h.runtime.store.tickets.save(stored)
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 })
    try {
      executor().sweep()
      await new Promise(resolve => setImmediate(resolve))
    } finally { vi.useRealTimers() }
    expect(h.runtime.store.tickets.get(ticket.id)!.assignments.at(-1)!.report?.state).toBe('waiting')
    expect(agent.cancel).not.toHaveBeenCalled()
  })
})
