/**
 * A11 Simplified Exclusive Unlocked Window Lock (`navigator.locks`).
 * Keeps any second tab/window locked and asks the user to lock or close the first;
 * no automatic live takeover.
 */

export interface ExclusiveLockHandle {
  readonly acquired: boolean;
  release(): void;
}

const LOCK_NAME = "pwdmngr:active-unlocked-session";

export function tryAcquireExclusiveUnlockLock(): Promise<ExclusiveLockHandle> {
  if (typeof navigator === "undefined" || !("locks" in navigator)) {
    return Promise.resolve({ acquired: true, release() {} });
  }
  return new Promise((resolve) => {
    let releaseFn: (() => void) | null = null;
    navigator.locks
      .request(LOCK_NAME, { mode: "exclusive", ifAvailable: true }, (lock) => {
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
        resolve({ acquired: false, release() {} });
      });
  });
}
