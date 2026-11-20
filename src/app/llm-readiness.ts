/** Model-provider adapter readiness: a bounded startup wait and a launch gate against the startup race. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** DSH's LLM service registered, replaced, or removed a provider adapter. */
    'llm/adapters-updated'(): void
  }
}

/**
 * Whether a model adapter is registered for `provider`, or any adapter when `provider` is undefined (the role then uses
 * the host's default model). Reads as ready when the host exposes no adapter listing, such as older hosts and test doubles.
 */
export function adapterReady(ctx: Context, provider: string | undefined): boolean {
  try {
    const list = (ctx.llm as { listProviders?: () => readonly { id: string }[] } | undefined)?.listProviders
    if (typeof list !== 'function') return true
    const providers = list.call(ctx.llm)
    return provider === undefined ? providers.length > 0 : providers.some(item => item.id === provider)
  } catch { return true }
}

/**
 * Resolves once every provider in `providers` has a registered adapter (any adapter for `undefined`), when `timeoutMs`
 * pass, or when `signal` aborts, whichever comes first; listens for DSH's `llm/adapters-updated` between checks.
 */
export async function waitForAdapters(ctx: Context, providers: readonly (string | undefined)[], timeoutMs: number, signal?: AbortSignal): Promise<void> {
  const needed = [...new Set(providers)]
  if (needed.every(provider => adapterReady(ctx, provider))) return
  await new Promise<void>(resolve => {
    let off: (() => void) | undefined
    const done = () => { clearTimeout(timer); off?.(); signal?.removeEventListener('abort', done); resolve() }
    const check = () => { if (needed.every(provider => adapterReady(ctx, provider))) done() }
    const timer = setTimeout(done, timeoutMs)
    timer.unref?.()
    try { off = ctx.on('llm/adapters-updated', check) } catch { /* A host without the event resolves on the timeout. */ }
    signal?.addEventListener('abort', done, { once: true })
  })
}
