/**
 * Atomic file replacement with a Windows-safe fallback.
 *
 * `replaceFileAtomicOrDirect()` implements the classic write-temp-then-rename
 * dance, but unlike a plain `rename` it survives the two failure modes that
 * actually happen on Windows developer machines:
 *
 *   1. `rename()` over an existing file throws `EPERM`/`EACCES` when an editor,
 *      a virus scanner or a Dropbox-style indexer holds a handle on the target.
 *      We retry a few times (default: 3 retries, 50 ms apart) because those
 *      failures are usually transient.
 *   2. If the retries are exhausted we degrade to a *direct overwrite* of the
 *      target. That is not atomic, but durable state that is occasionally
 *      rewritten in place beats state that cannot be written at all — the
 *      reader side tolerates a torn file (`factory.json` corruption is reported,
 *      mailbox lines are parsed individually and malformed lines are skipped).
 *
 * The temporary file is removed on **every** exit path. If both the rename path
 * and the direct-write path fail, an `AggregateError` carrying every underlying
 * failure is thrown.
 *
 * Every filesystem call goes through the injected {@link FilePrimitives} face so
 * the store can be exercised against fault-injecting fakes without touching the
 * disk (see the self-test notes in `store.ts`).
 *
 * Host-only module: Node built-ins are allowed here, and every relative import
 * carries a `.js` extension (the host program compiles with `module: NodeNext`).
 *
 * @module dsh-code-factory/store/atomic
 */

import {
  appendFile as fsAppendFile,
  cp as fsCp,
  mkdir as fsMkdir,
  readFile as fsReadFile,
  readdir as fsReaddir,
  rename as fsRename,
  rm as fsRm,
  stat as fsStat,
  writeFile as fsWriteFile,
} from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

/* -------------------------------------------------------------- primitives */

/** Options accepted by the write-side primitives. A subset of `node:fs` options. */
export interface WritePrimitiveOptions {
  readonly encoding?: BufferEncoding
  readonly mode?: number
  readonly flag?: string
}

/**
 * The exact slice of `node:fs/promises` the store uses.
 *
 * Injecting it buys two things: the self-test can simulate a locked/EPERM
 * filesystem without a real AV product, and future hosts (a sandboxed DSH
 * worker, a vscode extension host) can swap in a mediated implementation.
 */
export interface FilePrimitives {
  /** Create a directory. `recursive` defaults to true in the Node adapter. */
  mkdir(dir: string, options?: { recursive?: boolean }): Promise<unknown>
  /** Write a whole file. Used for the temp file and for the direct-overwrite fallback. */
  writeFile(file: string, data: string, options?: WritePrimitiveOptions): Promise<unknown>
  /** Read a whole file as text. */
  readFile(file: string, options?: { encoding?: BufferEncoding }): Promise<string>
  /** Append one chunk. The mailbox writer relies on this being `O_APPEND`. */
  appendFile(file: string, data: string, options?: WritePrimitiveOptions): Promise<unknown>
  /** Rename/move. May throw `EPERM` on Windows when the target is held open. */
  rename(from: string, to: string): Promise<unknown>
  /** Remove a file or directory. `force` defaults to true in the Node adapter. */
  rm(target: string, options?: { force?: boolean; recursive?: boolean }): Promise<unknown>
  /** List directory entry names. */
  readdir(dir: string): Promise<readonly string[]>
  /** Stat a file. Only the size is needed by the artifact register. */
  stat(file: string): Promise<{ size: number }>
  /** Recursive copy, used by the cross-device archive fallback. */
  cp(from: string, to: string, options?: { recursive?: boolean }): Promise<unknown>
}

/** The real filesystem. Default `primitives` for every store call. */
export const nodeFilePrimitives: FilePrimitives = {
  mkdir: (dir, options) => fsMkdir(dir, { recursive: options?.recursive ?? true }),
  writeFile: (file, data, options) => fsWriteFile(file, data, options ?? {}),
  readFile: (file, options) => fsReadFile(file, { encoding: options?.encoding ?? 'utf8' }),
  appendFile: (file, data, options) => fsAppendFile(file, data, options ?? {}),
  rename: (from, to) => fsRename(from, to),
  rm: (target, options) => fsRm(target, { force: options?.force ?? true, recursive: options?.recursive ?? false }),
  readdir: async (dir) => await fsReaddir(dir),
  stat: async (file) => {
    const info = await fsStat(file)
    return { size: info.size }
  },
  cp: (from, to, options) => fsCp(from, to, { recursive: options?.recursive ?? true }),
}

/* ------------------------------------------------------------- temp naming */

/** Monotonic counter so two temp files in the same millisecond never collide. */
let tempSequence = 0

/**
 * Build a unique sibling path for `file`.
 *
 * The temp file MUST live in the same directory as the target: `rename()` is
 * only guaranteed to be atomic within one filesystem/volume.
 */
export function temporaryPathFor(file: string, tag = 'tmp'): string {
  tempSequence = (tempSequence + 1) % 1_000_000
  const unique = [
    process.pid.toString(36),
    Date.now().toString(36),
    tempSequence.toString(36),
    randomBytes(4).toString('hex'),
  ].join('-')
  return `${file}.${tag}-${unique}.tmp`
}

/* ----------------------------------------------------------------- options */

/** Default extra rename attempts after the first one. */
export const DEFAULT_RENAME_RETRIES = 3
/** Default delay between rename attempts, in milliseconds. */
export const DEFAULT_RENAME_RETRY_DELAY_MS = 50

/** Options for {@link replaceFileAtomicOrDirect}. */
export interface ReplaceFileOptions {
  /** Extra rename attempts after the first one. Default {@link DEFAULT_RENAME_RETRIES}. */
  readonly retries?: number
  /** Delay between rename attempts in ms. Default {@link DEFAULT_RENAME_RETRY_DELAY_MS}. */
  readonly retryDelayMs?: number
  /** Encoding for both the temp write and the direct fallback. Default `utf8`. */
  readonly encoding?: BufferEncoding
  /** Create the parent directory first. Default true. */
  readonly ensureDir?: boolean
  /** File mode for newly created files. */
  readonly mode?: number
  /** Injected sleep, so tests can run the retry loop without real delay. */
  readonly sleep?: (ms: number) => Promise<void>
  /** Called after each failed rename that will be retried. */
  readonly onRetry?: (error: unknown, attempt: number) => void
  /** Called when the rename path gave up and the direct overwrite is attempted. */
  readonly onFallback?: (error: unknown, attempts: number) => void
  /** Called when the temp file could not be removed after a successful write. */
  readonly onCleanupError?: (error: unknown) => void
}

/** What {@link replaceFileAtomicOrDirect} ended up doing. Useful for diagnostics. */
export interface ReplaceFileReport {
  /** The target file that now holds `content`. */
  readonly file: string
  /** The temp path that was used (and removed). */
  readonly temporary: string
  /** `rename` = atomic path succeeded, `direct` = degraded overwrite was used. */
  readonly strategy: 'rename' | 'direct'
  /** Number of rename attempts made (0 when the temp write itself failed). */
  readonly attempts: number
  /** The last rename failure, only set when `strategy === 'direct'`. */
  readonly renameError?: unknown
}

/** Real timer sleep. */
export function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms)
  })
}

/* ------------------------------------------------------------------ errors */

/** True for the Windows/AV "someone holds a handle" family of rename failures. */
export function isPermissionError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EEXIST'
}

/* ---------------------------------------------------------------- replace */

/**
 * Write `content` to `file`, preferring an atomic same-directory rename.
 *
 * Steps:
 *  1. `mkdir -p dirname(file)` (unless `ensureDir: false`).
 *  2. write `content` to `temporary`.
 *  3. `rename(temporary, file)` with up to `retries` extra attempts, `retryDelayMs` apart.
 *  4. on exhaustion, overwrite `file` directly.
 *  5. always `rm(temporary, { force: true })`.
 *
 * @throws AggregateError when the rename path *and* the direct path both failed.
 *         The temp-file cleanup failure (if any) is appended to `errors`.
 */
export async function replaceFileAtomicOrDirect(
  temporary: string,
  file: string,
  content: string,
  primitives: FilePrimitives = nodeFilePrimitives,
  options: ReplaceFileOptions = {},
): Promise<ReplaceFileReport> {
  const retries = Math.max(0, Math.trunc(options.retries ?? DEFAULT_RENAME_RETRIES))
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RENAME_RETRY_DELAY_MS)
  const encoding = options.encoding ?? 'utf8'
  const sleep = options.sleep ?? defaultSleep
  const maxAttempts = retries + 1

  const failures: unknown[] = []
  const renameFailures: unknown[] = []
  let strategy: 'rename' | 'direct' | undefined
  let attempts = 0
  let cleanupError: unknown

  const writeOptions: WritePrimitiveOptions =
    options.mode !== undefined ? { encoding, flag: 'w', mode: options.mode } : { encoding, flag: 'w' }

  const notify = (fn: ((...args: never[]) => void) | undefined, ...args: unknown[]): void => {
    if (!fn) return
    try {
      ;(fn as unknown as (...a: unknown[]) => void)(...args)
    } catch {
      /* diagnostics must never break the write */
    }
  }

  if (options.ensureDir !== false) {
    try {
      await primitives.mkdir(path.dirname(file), { recursive: true })
    } catch (error) {
      // Without a parent directory neither path can succeed: report and stop.
      throw new AggregateError([error], `cannot create parent directory for ${file}`)
    }
  }

  try {
    await primitives.writeFile(temporary, content, writeOptions)

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt
      try {
        await primitives.rename(temporary, file)
        strategy = 'rename'
        break
      } catch (error) {
        renameFailures.push(error)
        if (attempt < maxAttempts) {
          notify(options.onRetry, error, attempt)
          await sleep(retryDelayMs)
          continue
        }
        // Exhausted: fall through to the direct overwrite below.
      }
    }
  } catch (error) {
    // The temp write itself failed (read-only volume, ENOSPC, …). Still try the
    // direct path: it is the last chance to make the state durable.
    failures.push(error)
    notify(options.onFallback, error, attempts)
  }

  if (strategy === undefined) {
    const renameError = renameFailures.length > 0 ? renameFailures[renameFailures.length - 1] : undefined
    if (renameError !== undefined) {
      failures.push(renameError)
      notify(options.onFallback, renameError, attempts)
    }
    try {
      await primitives.writeFile(file, content, writeOptions)
      strategy = 'direct'
    } catch (error) {
      failures.push(error)
    }
  }

  try {
    await primitives.rm(temporary, { force: true })
  } catch (error) {
    // A leftover temp file is noise, not a correctness problem — but it is worth
    // reporting, and it must not mask a successful write.
    cleanupError = error
    failures.push(error)
  }

  if (strategy === undefined) {
    const detail = renameFailures.length > 0 ? `${renameFailures.length} rename attempt(s) failed` : 'temporary write failed'
    throw new AggregateError(failures, `cannot persist ${file}: ${detail} and the direct overwrite also failed`)
  }

  if (cleanupError !== undefined) notify(options.onCleanupError, cleanupError)

  if (strategy === 'direct' && renameFailures.length > 0) {
    return { file, temporary, strategy, attempts, renameError: renameFailures[renameFailures.length - 1] }
  }
  return { file, temporary, strategy, attempts }
}
