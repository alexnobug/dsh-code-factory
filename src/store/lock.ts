/**
 * In-process per-key serialisation for factory state mutations.
 *
 * `withFactoryLock(key, fn)` chains `fn` onto the tail of a promise queue keyed
 * by `key`, so two concurrent read-modify-write sequences on the same factory
 * can never interleave. The queue is process-local on purpose: the store is the
 * durable truth for *one* host process, and the DSH plugin owns exactly one
 * store instance per workspace. Cross-process writers are not a supported
 * scenario (the host is single-writer by design).
 *
 * ## Contract for callers
 *
 * - Everything that reads state, changes it and writes it back MUST run inside
 *   `withFactoryLock(store.lockKey(factoryId), …)`.
 * - Do NOT nest `withFactoryLock` on the same key: it cannot be satisfied and
 *   would deadlock. The lock detects this via `AsyncLocalStorage` and rejects
 *   with {@link FactoryLockReentryError} instead of hanging.
 * - Inside a locked window, every `await` of work that **starts, wakes or tears
 *   down another session** (member spawn, prompt delivery, drain, interrupt) MUST
 *   be wrapped in `runDetachedFromFactoryLocks(…)`. That work's async lineage
 *   otherwise inherits this task's held set, and the woken session's first
 *   attempt to mutate the same factory is rejected as a false re-entry.
 * - `factoryLockQueueKeys()` / `factoryLockQueueStats()` exist for diagnostics
 *   and leak hunting (an entry that never disappears means a task never settled).
 *
 * @module dsh-code-factory/store/lock
 */

import { AsyncLocalStorage } from 'node:async_hooks'

import { FactoryError } from './state.js'

/* ------------------------------------------------------------------ errors */

/**
 * Raised when a task tries to take a lock it already holds (would deadlock).
 *
 * The verdict comes from the ambient held-set, so it is deliberately *not* an
 * authority on "does this task own the lock": a window detached with
 * {@link runDetachedFromFactoryLocks} looks un-held to this guard, and a task
 * that reaches the same key from a detached window therefore queues behind the
 * holder instead of being rejected. That is the intended trade (see the helper).
 */
export class FactoryLockReentryError extends FactoryError {
  /** The key that was requested twice. */
  readonly key: string

  constructor(key: string) {
    super('lock_reentry', `withFactoryLock("${key}") was called from inside a task that already holds it; ` +
      'nesting the same key deadlocks — restructure the call or drop the inner lock')
    this.name = 'FactoryLockReentryError'
    this.key = key
  }
}

/** Raised when an opt-in acquisition timeout expires before the queue hands over. */
export class FactoryLockTimeoutError extends FactoryError {
  /** The key whose queue never drained in time. */
  readonly key: string
  /** The timeout that expired, in milliseconds. */
  readonly timeoutMs: number

  constructor(key: string, timeoutMs: number) {
    super('lock_timeout', `withFactoryLock("${key}") did not acquire the lock within ${timeoutMs}ms`)
    this.name = 'FactoryLockTimeoutError'
    this.key = key
    this.timeoutMs = timeoutMs
  }
}

/* ------------------------------------------------------------------- state */

interface QueueEntry {
  /** Resolves when the whole queue (including the newest task) has settled. */
  tail: Promise<void>
  /** Number of tasks queued or running for this key. */
  pending: number
}

/** key -> queue. Entries are deleted as soon as `pending` drops to 0. */
const queues = new Map<string, QueueEntry>()

/** The set of keys the current async context is already inside. */
const held = new AsyncLocalStorage<ReadonlySet<string>>()

/* ------------------------------------------------------------------- api */

/** Options for {@link withFactoryLock}. */
export interface FactoryLockOptions {
  /**
   * Opt-in acquisition timeout. When it expires the caller gets a
   * {@link FactoryLockTimeoutError} but the queued task keeps running — a timeout
   * is a diagnostic escape hatch, NOT a way to cancel work.
   */
  readonly timeoutMs?: number
}

/** Normalise a lock key. Empty keys are rejected loudly (they would be shared state). */
export function normalizeFactoryLockKey(key: string): string {
  const normalized = typeof key === 'string' ? key.trim() : ''
  if (normalized === '') throw new FactoryError('lock_key', 'factory lock key must be a non-empty string')
  return normalized
}

/** Keys with a live queue right now. */
export function factoryLockQueueKeys(): string[] {
  return [...queues.keys()].sort()
}

/** Queue depth per key, for diagnostics and leak checks. */
export function factoryLockQueueStats(): { key: string; pending: number }[] {
  return [...queues.entries()]
    .map(([key, entry]) => ({ key, pending: entry.pending }))
    .sort((a, b) => a.key.localeCompare(b.key))
}

/** Keys held by the *current* async context (re-entry diagnostics). */
export function factoryLockHeldKeys(): string[] {
  return [...(held.getStore() ?? [])].sort()
}

/** True when the current async context already holds `key`. */
export function isFactoryLockHeld(key: string): boolean {
  return held.getStore()?.has(normalizeFactoryLockKey(key)) ?? false
}

/** The empty held-set: a task detached from every factory lock. */
const DETACHED_LOCK_CONTEXT: ReadonlySet<string> = new Set<string>()

/**
 * Run `fn` with the held-key set cleared.
 *
 * Member-facing I/O (member spawn, prompt delivery, drain, interrupt) is awaited
 * inside a locked window, and the held key would otherwise ride
 * `AsyncLocalStorage` into the session started by that call — leaving that
 * session's first factory mutation rejected as a re-entry. The lock's scope is
 * the state mutation it protects, never the session a mutation wakes.
 *
 * The wrapper is transparent: it returns whatever `fn` returns, rethrows what it
 * throws, and restores the caller's context on the way out (including on throw).
 *
 * @param fn - the host call that starts, wakes or tears down another session.
 * @returns `fn`'s own result, with the same sync/async shape.
 */
export function runDetachedFromFactoryLocks<T>(fn: () => Promise<T>): Promise<T>
/** Synchronous form: preserves the return value's type for sync call sites. */
export function runDetachedFromFactoryLocks<T>(fn: () => T): T
export function runDetachedFromFactoryLocks<T>(fn: () => T | Promise<T>): T | Promise<T> {
  return held.run(DETACHED_LOCK_CONTEXT, fn)
}

/**
 * Run `fn` exclusively with respect to every other task queued under `key`.
 *
 * Resolution order is FIFO. A rejecting task never poisons the queue: later
 * tasks still run, and the rejection is delivered only to the caller that owned
 * the failing task.
 */
export function withFactoryLock<T>(
  key: string,
  fn: () => T | Promise<T>,
  options: FactoryLockOptions = {},
): Promise<T> {
  const normalized = normalizeFactoryLockKey(key)

  if (held.getStore()?.has(normalized) === true) {
    return Promise.reject(new FactoryLockReentryError(normalized))
  }

  let entry = queues.get(normalized)
  if (!entry) {
    entry = { tail: Promise.resolve(), pending: 0 }
    queues.set(normalized, entry)
  }
  entry.pending += 1
  const current = entry

  const turn = current.tail
  const run: Promise<T> = turn.then(() => {
    const context = new Set<string>(held.getStore() ?? [])
    context.add(normalized)
    return held.run(context, async () => await fn())
  })

  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  current.tail = settled
  settled.then(() => {
    current.pending -= 1
    if (current.pending <= 0 && queues.get(normalized) === current) queues.delete(normalized)
  })

  const timeoutMs = options.timeoutMs
  if (timeoutMs === undefined || !(timeoutMs > 0)) return run

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new FactoryLockTimeoutError(normalized, timeoutMs))
    }, timeoutMs)
    // Never keep the host process alive just for a lock watchdog.
    ;(timer as unknown as { unref?: () => void }).unref?.()
  })

  return Promise.race<T>([run, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}
