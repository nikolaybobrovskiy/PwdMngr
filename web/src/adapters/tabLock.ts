/**
 * A11 Simplified Exclusive Unlocked Window Lock (`navigator.locks`).
 * Keeps any second tab/window locked and asks the user to lock or close the first;
 * no automatic live takeover.
 */

export interface ExclusiveLockHandle {
  readonly acquired: boolean;
  readonly unavailable?: boolean;
  release(): void;
}

export interface ExclusiveLockProvider {
  tryAcquire(lockName?: string): Promise<ExclusiveLockHandle>;
}

const DEFAULT_LOCK_NAME = "pwdmngr:active-unlocked-session";

export function tryAcquireExclusiveUnlockLock(lockName = DEFAULT_LOCK_NAME): Promise<ExclusiveLockHandle> {
  if (typeof navigator === "undefined" || !navigator.locks?.request) {
    return Promise.resolve({ acquired: false, unavailable: true, release() {} });
  }
  return new Promise((resolve) => {
    let releaseFn: (() => void) | null = null;
    navigator.locks
      .request(lockName, { mode: "exclusive", ifAvailable: true }, (lock) => {
        if (!lock) {
          resolve({ acquired: false, release() {} });
          return;
        }
        return new Promise<void>((releaseLock) => {
          releaseFn = releaseLock;
          resolve({
            acquired: true,
            release() {
              if (releaseFn) {
                const fn = releaseFn;
                releaseFn = null;
                fn();
              }
            },
          });
        });
      })
      .catch(() => {
        resolve({ acquired: false, unavailable: true, release() {} });
      });
  });
}

export const browserTabLockProvider: ExclusiveLockProvider = {
  tryAcquire: tryAcquireExclusiveUnlockLock,
};

/**
 * Deterministic in-memory exclusive lock broker for testing multi-tab A11 races in Node 24.
 */
export class InMemoryTabLockBroker implements ExclusiveLockProvider {
  private readonly held = new Set<string>();

  async tryAcquire(lockName = DEFAULT_LOCK_NAME): Promise<ExclusiveLockHandle> {
    if (this.held.has(lockName)) {
      return { acquired: false, release() {} };
    }
    this.held.add(lockName);
    let released = false;
    return {
      acquired: true,
      release: () => {
        if (!released) {
          released = true;
          this.held.delete(lockName);
        }
      },
    };
  }

  isLocked(lockName = DEFAULT_LOCK_NAME): boolean {
    return this.held.has(lockName);
  }
}
