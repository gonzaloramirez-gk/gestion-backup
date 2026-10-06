import { AsyncLocalStorage } from "node:async_hooks"

import { getWriteVersion } from "./query-switch"

const readRequests = new AsyncLocalStorage<Map<string, Promise<unknown>>>()

/**
 * Opt-in scope for a server read/render. Never wrap sync jobs or mutations:
 * operational writes deliberately do not advance getWriteVersion(). Nothing
 * is retained across requests, and nested scopes reuse the current context.
 */
export function withReadOnlyRequest<T>(loader: () => Promise<T>): Promise<T> {
  if (readRequests.getStore()) return loader()
  return readRequests.run(new Map(), loader)
}

/**
 * Bind deferred server reads (for example a Suspense child) explicitly to the
 * current render context. The closure belongs to that request only: never
 * store it globally. Outside a scope, each invocation creates a fresh scope.
 */
export type ReadOnlyRequestContext = {
  run<T>(loader: () => Promise<T>): Promise<T>
}

export function captureReadOnlyRequest(): ReadOnlyRequestContext {
  const context = readRequests.getStore()
  return {
    run: <T>(loader: () => Promise<T>) => context
      ? readRequests.run(context, loader)
      : withReadOnlyRequest(loader),
  }
}

/** Share only read promises; regular local writes start a new memo generation. */
export function withRequestRead<T>(name: string, loader: () => Promise<T>): Promise<T> {
  const context = readRequests.getStore()
  if (!context) return loader()
  const key = JSON.stringify([process.env.TURSO_DATABASE_URL ?? "file", getWriteVersion(), name])
  const hit = context.get(key)
  if (hit) return hit as Promise<T>
  const pending = Promise.resolve().then(loader)
  context.set(key, pending)
  // Failures must be retryable, including concurrent version lookup failures.
  void pending.catch(() => {
    if (context.get(key) === pending) context.delete(key)
  })
  return pending
}
