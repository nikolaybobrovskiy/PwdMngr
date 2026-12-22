/**
 * A8 Single-Account Profile Guard & B12/R7 Camera/Photo Safety Guards.
 *
 * - Enforces at most one local family account per browser profile (A8).
 * - Immediately stops active media tracks on app switch, lock, or cancel (B12/R7).
 * - Rejects late-arriving photos / scan inputs if the vault locked while picker was open.
 */

export interface ActiveLocalProfile {
  readonly accountId: string;
  readonly username: string;
  /** Last server-confirmed role, for offline presentation only. */
  readonly isAdmin?: boolean;
  readonly deviceAuthId: string;
  readonly apiBaseUrl: string;
  readonly bearerToken?: string;
  readonly kdfSalt?: string;
  readonly kdfMemoryKib?: number;
  readonly kdfIterations?: number;
  readonly kdfParallelism?: number;
  readonly passwordVersion?: number;
  readonly wrappedVaultKey?: { readonly nonce: string; readonly ciphertext: string };
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const PROFILE_STORAGE_KEY = "pwdmngr:v1:active-profile";

export class SingleAccountProfileGuard {
  private readonly storage: KeyValueStorageLike;
  private blocked = false;

  /** A failed read is not proof that this browser has no local account. */
  get readBlocked(): boolean { return this.blocked; }

  constructor(storage?: KeyValueStorageLike) {
    if (storage) {
      this.storage = storage;
    } else if ("localStorage" in globalThis || typeof window !== "undefined") {
      // Do not touch the getter until the guarded read (private browsing can deny it).
      this.storage = {
        getItem: key => globalThis.localStorage.getItem(key),
        setItem: (key, value) => globalThis.localStorage.setItem(key, value),
        removeItem: key => globalThis.localStorage.removeItem(key),
      };
    } else {
      const mem = new Map<string, string>();
      this.storage = {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => {
          mem.set(k, v);
        },
        removeItem: (k) => {
          mem.delete(k);
        },
      };
    }
  }

  getActiveProfile(): ActiveLocalProfile | null {
    this.blocked = false;
    try {
      const raw = this.storage.getItem(PROFILE_STORAGE_KEY);
      if (raw === null) return null;
      const parsed = JSON.parse(raw) as Partial<ActiveLocalProfile>;
      if (
        typeof parsed.accountId === "string" &&
        typeof parsed.username === "string" &&
        typeof parsed.deviceAuthId === "string" &&
        typeof parsed.apiBaseUrl === "string"
      ) {
        const wvk = parsed.wrappedVaultKey;
        const validWrapped =
          wvk && typeof wvk.nonce === "string" && typeof wvk.ciphertext === "string"
            ? { nonce: wvk.nonce, ciphertext: wvk.ciphertext }
            : undefined;
        return {
          accountId: parsed.accountId,
          username: parsed.username,
          ...(typeof parsed.isAdmin === "boolean" ? { isAdmin: parsed.isAdmin } : {}),
          deviceAuthId: parsed.deviceAuthId,
          apiBaseUrl: parsed.apiBaseUrl,
          ...(typeof parsed.bearerToken === "string" ? { bearerToken: parsed.bearerToken } : {}),
          ...(typeof parsed.kdfSalt === "string" ? { kdfSalt: parsed.kdfSalt } : {}),
          ...(typeof parsed.kdfMemoryKib === "number" ? { kdfMemoryKib: parsed.kdfMemoryKib } : {}),
          ...(typeof parsed.kdfIterations === "number" ? { kdfIterations: parsed.kdfIterations } : {}),
          ...(typeof parsed.kdfParallelism === "number" ? { kdfParallelism: parsed.kdfParallelism } : {}),
          ...(typeof parsed.passwordVersion === "number" ? { passwordVersion: parsed.passwordVersion } : {}),
          ...(validWrapped ? { wrappedVaultKey: validWrapped } : {}),
        };
      }
    } catch {
      // A damaged record and an inaccessible store both require a safe retry.
    }
    this.blocked = true;
    return null;
  }

  /**
   * A8: Admit an account into this browser profile.
   * Rejects admitting a different account_id until explicit sign-out & wipe clears the prior profile.
   */
  admitAccount(
    profile: ActiveLocalProfile,
  ): { readonly ok: true } | { readonly ok: false; readonly code: "another_account_present"; readonly activeAccountId: string } {
    const existing = this.getActiveProfile();
    if (this.blocked) throw new Error("local_storage_error");
    if (existing && existing.accountId !== profile.accountId) {
      return {
        ok: false,
        code: "another_account_present",
        activeAccountId: existing.accountId,
      };
    }
    this.storage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(profile));
    return { ok: true };
  }

  updateRole(accountId: string, deviceAuthId: string, isAdmin: boolean): boolean {
    const active = this.getActiveProfile();
    if (!active || active.accountId !== accountId || active.deviceAuthId !== deviceAuthId) return false;
    if (active.isAdmin !== isAdmin) this.storage.setItem(PROFILE_STORAGE_KEY, JSON.stringify({ ...active, isAdmin }));
    return true;
  }

  clearProfile(): void {
    this.storage.removeItem(PROFILE_STORAGE_KEY);
  }
}

/** A short, automatically assigned label, not a device identifier. */
export function deviceLabel(ua: string): string {
  const browser = /Edg(?:A|iOS)?\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera"
    : /Firefox\/|FxiOS\//.test(ua) ? "Firefox" : /Chrome\/|CriOS\//.test(ua) ? "Chrome"
    : /Safari\//.test(ua) ? "Safari" : "Web";
  const os = ["iPhone", "iPad", "Android", "Windows", "CrOS", "Mac OS X", "Linux"].find(s => ua.includes(s));
  return os ? `${browser} · ${os === "Mac OS X" ? "macOS" : os === "CrOS" ? "ChromeOS" : os}` : browser;
}

/** A pasted invitation never determines which server receives the registration. */
export function invitationCode(input: string, appUrl: string): string | null {
  const raw = input.trim();
  const valid = /^[A-Za-z0-9_-]{16,256}$/;
  if (valid.test(raw)) return raw;
  try {
    const url = new URL(raw);
    const app = new URL(appUrl);
    if (url.origin !== app.origin || url.pathname !== app.pathname || url.username || url.password) return null;
    const params = new URLSearchParams(url.hash.slice(1));
    const value = params.get("invite");
    return params.size === 1 && value && valid.test(value) ? value : null;
  } catch {
    return null;
  }
}

export interface StoppableTrack {
  stop(): void;
}

export interface StoppableStream {
  getTracks(): readonly StoppableTrack[];
}

/**
 * B12 / R7: Immediately halts any active camera stream on app switch, lock, or cancel,
 * and gates photo/scan acceptance on an uninterrupted unlocked session epoch.
 */
export class CameraSafetyGuard {
  private readonly activeStreams = new Set<StoppableStream>();
  public stoppedTrackCount = 0;

  registerStream(stream: StoppableStream): void {
    this.activeStreams.add(stream);
  }

  hasActiveCamera(): boolean {
    return this.activeStreams.size > 0;
  }

  stopAll(): number {
    let stoppedNow = 0;
    for (const stream of this.activeStreams) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
          stoppedNow += 1;
          this.stoppedTrackCount += 1;
        } catch {
          // ignore already-stopped track errors
        }
      }
    }
    this.activeStreams.clear();
    return stoppedNow;
  }

  /**
   * B12: Accept a selected photo ONLY if the vault stayed unlocked across the same session epoch.
   */
  canAcceptSelectedPhoto(
    startedEpoch: number,
    currentEpoch: number,
    isUnlocked: boolean,
  ): boolean {
    return isUnlocked && startedEpoch === currentEpoch;
  }
}
