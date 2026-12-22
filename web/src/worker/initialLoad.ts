/**
 * B1: first vault load on a NEW device (online_sign_in without a completed local copy).
 *
 * Until a full successful exchange is confirmed (runtime lastSyncAt set by a completed sync,
 * no sync failure, still unlocked, every stored record readable) the new runtime must not
 * publish state, must not accept edits/unlock, and the profile must not be admitted.
 * On failure the runtime is locked and stays blocked until a fresh sign-in replaces it.
 * Success is never inferred from whenIdle() or an empty outbox alone.
 */

export interface InitialLoadRuntime {
  triggerSyncNow(): void;
  whenIdle(): Promise<void>;
  getSyncProgress(): { readonly lastSyncAt: string | null; readonly failed: boolean };
  isUnlockedInMemory(): boolean;
  lock(): unknown;
  /** Number of stored, non-deleted records that could not be opened/decoded. */
  countUnreadableRecords(): Promise<number>;
}

export type InitialLoadResult = { readonly ok: true } | { readonly ok: false; readonly code: "initial_load_failed" };

export function isInitialLoad(
  existingAccountId: string | undefined,
  signedInAccountId: string,
): "initial" | "existing" | "another_account_present" {
  if (!existingAccountId) return "initial";
  return existingAccountId === signedInAccountId ? "existing" : "another_account_present";
}

/** Commands allowed while an initial load is pending or has failed (non-mutating, non-unlocking). */
const ALLOWED_WHILE_GATED = new Set<string>(["lock", "sign_out", "check_sign_out", "get_diagnostics", "set_online"]);

export class InitialLoadGate {
  private pending: object | null = null;
  private failed: object | null = null;

  begin(runtime: object): void {
    this.pending = runtime;
    this.failed = null;
  }

  /** Clears gating for a runtime that is not an initial load (existing completed copy). */
  clear(): void {
    this.pending = null;
    this.failed = null;
  }

  isPending(runtime: object): boolean {
    return this.pending === runtime;
  }

  isFailed(runtime: object): boolean {
    return this.failed === runtime;
  }

  /** True if state/views of this runtime may be posted to the UI. */
  mayPublish(runtime: object): boolean {
    return this.pending !== runtime && this.failed !== runtime && this.pending === null;
  }

  blocksCommand(type: string): boolean {
    if (this.pending === null && this.failed === null) return false;
    return !ALLOWED_WHILE_GATED.has(type);
  }

  complete(runtime: object): boolean {
    if (this.pending !== runtime) return false;
    this.pending = null;
    return true;
  }

  fail(runtime: object): void {
    if (this.pending === runtime) this.pending = null;
    if (this.pending === null) this.failed = runtime;
  }
}

export async function runInitialLoad(runtime: InitialLoadRuntime, gate: InitialLoadGate): Promise<InitialLoadResult> {
  const failClosed = (): InitialLoadResult => {
    try {
      runtime.lock();
    } catch {
      // already locked
    }
    gate.fail(runtime);
    return { ok: false, code: "initial_load_failed" };
  };
  if (!gate.isPending(runtime)) return failClosed();
  try {
    runtime.triggerSyncNow();
    await runtime.whenIdle();
    if (!gate.isPending(runtime)) return failClosed();
    const progress = runtime.getSyncProgress();
    if (progress.failed || progress.lastSyncAt === null || !runtime.isUnlockedInMemory()) return failClosed();
    const unreadable = await runtime.countUnreadableRecords();
    if (unreadable !== 0 || !gate.isPending(runtime) || !runtime.isUnlockedInMemory()) return failClosed();
  } catch {
    return failClosed();
  }
  return gate.complete(runtime) ? { ok: true } : failClosed();
}
