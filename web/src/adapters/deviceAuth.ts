import {
  base64ToBytes,
  bytesToBase64,
  type Base64Bytes,
  type protocol_EncryptedEnvelope,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";

/**
 * Gate 2 Optional Device Authentication Adapter (A14 / A15 / A27).
 *
 * Security & Platform Policy:
 * - OFF by default; exposed ONLY on environments verified in Gate 2 (A6 matrix) with hardware/OS
 *   WebAuthn user-verifying platform authenticator + PRF extension support.
 * - Never collects or sees the OS PIN; always requires disclosure that OS PIN may satisfy OS check.
 * - Never stores raw PRF output, vault key, or master password; IDB stores ONLY credentialId,
 *   random PRF salt, and AK0 AEAD-wrapped vault key bound to (accountId, deviceAuthId, passwordVersion).
 * - Allowed strictly for offline local unlock and offline backup export (enforced by AK0);
 *   strictly forbidden for new-device sign-in, online restore, master-password change, device
 *   revocation, or permanent member deletion.
 */

export interface StoredDeviceAuthEnrollment {
  readonly credentialIdB64: Base64Bytes;
  readonly prfSaltB64: Base64Bytes;
  readonly wrappedVaultKey: protocol_EncryptedEnvelope;
  readonly passwordVersion: number;
  readonly deviceAuthId: string;
  readonly enrolledAt: string;
  readonly environmentId: string;
}

export interface DeviceAuthEnvironmentProbe {
  readonly supported: boolean;
  readonly verified: boolean;
  readonly prfSupported: boolean;
  readonly platform: string;
  readonly reason: string;
}

export type DeviceAuthEnrollOutput =
  | { readonly ok: true; readonly credentialIdB64: Base64Bytes; readonly prfOutputB64: Base64Bytes }
  | { readonly ok: false; readonly code: string };

export type DeviceAuthAssertOutput =
  | { readonly ok: true; readonly prfOutputB64: Base64Bytes }
  | { readonly ok: false; readonly code: string };

// Only these fixed labels may leave the adapter for local progress reporting.
export type EnrollmentStep = "create" | "created" | "get" | "get_unconfirmed" | "prf";

export interface DeviceAuthProvider {
  probeEnvironment(): Promise<DeviceAuthEnvironmentProbe>;
  enroll(opts: {
    readonly accountId: string;
    readonly username: string;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
  }): Promise<DeviceAuthEnrollOutput>;
  authenticate(opts: {
    readonly credentialIdB64: Base64Bytes;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
  }): Promise<DeviceAuthAssertOutput>;
}

export function isDeviceTestOrigin(origin: string): boolean {
  return origin === "https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev" || /^http:\/\/localhost:\d+$/.test(origin);
}

export function isHomeScreenApp(): boolean {
  return (navigator as Navigator & { standalone?: boolean }).standalone === true ||
    window.matchMedia?.("(display-mode: standalone)").matches === true;
}

/**
 * A6 Gate 2 Platform Classification:
 * Only environments with verified offline-restart WebAuthn PRF support are marked verified.
 * Unverified or legacy environments keep the enrollment switch disabled while retaining master-password unlock.
 */
export function classifyA6Platform(userAgent: string, launch?: { origin: string; standalone: boolean }): {
  readonly platform: string;
  readonly gate2PrfVerified: boolean;
} {
  const ua = userAgent || "";
  const isIos = /iPhone|iPad|iPod/i.test(ua);
  const isAndroid = /Android/i.test(ua);
  const isMac = /Macintosh|Mac OS X/i.test(ua) && !isIos;
  const isWindows = /Windows NT/i.test(ua);
  const isEdge = /Edg\//i.test(ua);
  const isChrome = /Chrome\//i.test(ua) && !isEdge;
  const isSafari = /Safari\//i.test(ua) && !isChrome && !isEdge;

  // Only the iPhone Home Screen flow passed the physical offline trial.
  // This permits an enrollment attempt, never an unlock or a synthetic PRF result.
  if (isIos) {
    const iphone = /\(iPhone; CPU iPhone OS (\d+)[_. ]/i.exec(ua);
    if (iphone && Number(iphone[1]) >= 18 && launch?.standalone && isDeviceTestOrigin(launch.origin)) {
      return { platform: "iphone-home-screen", gate2PrfVerified: true };
    }
    return { platform: "ios-safari-pwa", gate2PrfVerified: false };
  }
  if (isWindows && isChrome) return { platform: "windows-chrome", gate2PrfVerified: true };
  if (isWindows && isEdge) return { platform: "windows-edge", gate2PrfVerified: true };
  if (isMac && isChrome) return { platform: "macos-chrome", gate2PrfVerified: true };
  if (isAndroid && isChrome) return { platform: "android-chrome", gate2PrfVerified: true };
  // macOS Safari still needs its own physical offline-restart check.
  if (isMac && isSafari) return { platform: "macos-safari", gate2PrfVerified: false };
  return { platform: "unknown", gate2PrfVerified: false };
}

interface PrfExtensionResults {
  readonly prf?: {
    readonly enabled?: boolean;
    readonly results?: {
      readonly first?: ArrayBuffer | ArrayBufferView;
    };
  };
}

function readPrf(first: ArrayBuffer | ArrayBufferView): DeviceAuthAssertOutput {
  if (!(first instanceof ArrayBuffer) && !ArrayBuffer.isView(first)) return { ok: false, code: "prf_invalid_output" };
  const bytes = first instanceof ArrayBuffer ? new Uint8Array(first)
    : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  try {
    if (bytes.length !== 32) return { ok: false, code: "prf_invalid_output" };
    return { ok: true, prfOutputB64: bytesToBase64(bytes) };
  } finally { bytes.fill(0); }
}

function checkFailure(err: unknown): { ok: false; code: string } {
  // Never surface a browser-supplied message, stack or unknown exception name.
  if (err instanceof DOMException) {
    switch (err.name) {
      case "AbortError": return { ok: false, code: "os_check_cancelled" };
      case "NotAllowedError": return { ok: false, code: "os_check_not_allowed" };
      case "SecurityError": return { ok: false, code: "os_check_security" };
      case "InvalidStateError": return { ok: false, code: "os_check_invalid_state" };
      case "NotSupportedError": return { ok: false, code: "os_check_unsupported" };
      case "TimeoutError": return { ok: false, code: "os_check_timeout" };
    }
  }
  return { ok: false, code: "os_check_failed" };
}

/**
 * Real browser WebAuthn PRF Device Authentication Provider (main thread).
 * Runs offline against the OS platform authenticator (Windows Hello, Touch ID, Android Biometric,
 * or Chrome DevTools Virtual Authenticator in E2E).
 */
export class WebAuthnPrfDeviceAuthProvider implements DeviceAuthProvider {
  private readonly rpName = "PwdMngr";

  async probeEnvironment(): Promise<DeviceAuthEnvironmentProbe> {
    if (typeof window === "undefined" || !window.isSecureContext) {
      return {
        supported: false,
        verified: false,
        prfSupported: false,
        platform: "unknown",
        reason: "insecure_context",
      };
    }
    const { platform, gate2PrfVerified } = classifyA6Platform(navigator.userAgent, {
      origin: window.location?.origin ?? "", standalone: isHomeScreenApp(),
    });
    if (
      typeof PublicKeyCredential === "undefined" ||
      typeof navigator.credentials?.create !== "function" ||
      typeof navigator.credentials?.get !== "function"
    ) {
      return {
        supported: false,
        verified: false,
        prfSupported: false,
        platform,
        reason: "webauthn_unavailable",
      };
    }

    let uvpa = false;
    try {
      uvpa = await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch {
      uvpa = false;
    }
    if (!uvpa) {
      return {
        supported: false,
        verified: false,
        prfSupported: false,
        platform,
        reason: "no_platform_authenticator",
      };
    }

    // Check WebAuthn L3 getClientCapabilities("extension:prf") if exposed by the browser
    let advertised: boolean | undefined;
    const pkcAny = PublicKeyCredential as unknown as {
      getClientCapabilities?: () => Promise<Record<string, boolean>>;
    };
    if (typeof pkcAny.getClientCapabilities === "function") {
      try {
        const caps = await pkcAny.getClientCapabilities();
        if (typeof caps["extension:prf"] === "boolean") {
          advertised = caps["extension:prf"];
        }
      } catch {
        // Fall back to verified platform table
      }
    }

    const prfSupported = advertised ?? gate2PrfVerified;
    const verified = gate2PrfVerified && prfSupported;
    return {
      supported: true,
      verified,
      prfSupported,
      platform,
      reason: verified
        ? "verified_webauthn_prf"
        : advertised === false
          ? "prf_extension_unavailable"
          : "unverified_platform_matrix",
    };
  }

  async enroll(opts: {
    readonly accountId: string;
    readonly username: string;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
    readonly onStep?: (step: EnrollmentStep) => void;
  }): Promise<DeviceAuthEnrollOutput> {
    try {
      if (opts.signal?.aborted) return { ok: false, code: "os_check_cancelled" };
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const userIdBytes = new TextEncoder().encode(opts.accountId);
      const saltBytes = base64ToBytes(opts.prfSaltB64);

      const createOpts = {
        publicKey: {
          rp: { name: this.rpName, id: window.location.hostname },
          user: {
            id: userIdBytes,
            name: opts.username || "vault-member",
            displayName: opts.username || "Vault Member",
          },
          challenge,
          pubKeyCredParams: [
            { type: "public-key" as const, alg: -7 }, // ES256
            { type: "public-key" as const, alg: -257 }, // RS256
          ],
          authenticatorSelection: {
            authenticatorAttachment: "platform" as const,
            userVerification: "required" as const,
            residentKey: "preferred" as const,
          },
          timeout: 60_000,
          extensions: {
            prf: {
              eval: {
                first: saltBytes,
              },
            },
          },
        },
        signal: opts.signal,
      } as CredentialCreationOptions;

      opts.onStep?.("create");
      const cred = (await navigator.credentials.create(createOpts)) as PublicKeyCredential | null;
      if (!cred || opts.signal?.aborted) return { ok: false, code: "os_check_cancelled" };
      if (!cred.rawId?.byteLength) return { ok: false, code: "os_check_invalid_state" };
      opts.onStep?.("created");
      const credentialIdB64 = bytesToBase64(new Uint8Array(cred.rawId));
      const ext = cred.getClientExtensionResults() as unknown as PrfExtensionResults;
      if (ext?.prf?.enabled === false) return { ok: false, code: "prf_unsupported" };
      const first = ext?.prf?.results?.first;
      let result: DeviceAuthAssertOutput;
      if (first !== undefined) {
        result = readPrf(first);
      } else {
        // A missing hint is inconclusive. Never repeat create or select a different key.
        opts.onStep?.(ext?.prf?.enabled ? "get" : "get_unconfirmed");
        result = await this.authenticate({ credentialIdB64, prfSaltB64: opts.prfSaltB64, signal: opts.signal });
      }
      if (!result.ok) return result;
      opts.onStep?.("prf");
      return { ok: true, credentialIdB64, prfOutputB64: result.prfOutputB64 };
    } catch (err) { return checkFailure(err); }
  }

  async authenticate(opts: {
    readonly credentialIdB64: Base64Bytes;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
  }): Promise<DeviceAuthAssertOutput> {
    try {
      if (opts.signal?.aborted) return { ok: false, code: "os_check_cancelled" };
      const challenge = new Uint8Array(32);
      crypto.getRandomValues(challenge);
      const credId = base64ToBytes(opts.credentialIdB64);
      const saltBytes = base64ToBytes(opts.prfSaltB64);

      const getOpts = {
        publicKey: {
          rpId: window.location.hostname,
          challenge,
          allowCredentials: [
            {
              type: "public-key" as const,
              id: credId,
            },
          ],
          userVerification: "required" as const,
          timeout: 60_000,
          extensions: {
            prf: {
              eval: {
                first: saltBytes,
              },
            },
          },
        },
        signal: opts.signal,
      } as CredentialRequestOptions;

      const assertion = (await navigator.credentials.get(getOpts)) as PublicKeyCredential | null;
      if (!assertion || opts.signal?.aborted) return { ok: false, code: "os_check_cancelled" };
      if (!assertion.rawId?.byteLength || bytesToBase64(new Uint8Array(assertion.rawId)) !== opts.credentialIdB64) {
        return { ok: false, code: "prf_wrong_credential" };
      }
      const ext = assertion.getClientExtensionResults() as unknown as PrfExtensionResults;
      const first = ext?.prf?.results?.first;
      if (!first) return { ok: false, code: "prf_missing_output" };
      return readPrf(first);
    } catch (err) { return checkFailure(err); }
  }
}

/**
 * Deterministic in-memory WebAuthn PRF provider for automated tests (simulates verified vs unverified
 * environments, user cancellation, OS check delay racing vault lock, and cold offline restart).
 */
export class MockDeviceAuthProvider implements DeviceAuthProvider {
  public probeResult: DeviceAuthEnvironmentProbe;
  public cancelNextEnroll = false;
  public cancelNextAuth = false;
  public beforeEnrollHook: (() => Promise<void>) | null = null;
  private readonly secrets = new Map<string, Uint8Array>();

  constructor(opts?: Partial<DeviceAuthEnvironmentProbe>) {
    this.probeResult = {
      supported: opts?.supported ?? true,
      verified: opts?.verified ?? true,
      prfSupported: opts?.prfSupported ?? true,
      platform: opts?.platform ?? "windows-chrome",
      reason: opts?.reason ?? "verified_webauthn_prf",
    };
  }

  async probeEnvironment(): Promise<DeviceAuthEnvironmentProbe> {
    return { ...this.probeResult };
  }

  private async derivePrf(credSecret: Uint8Array, saltBytes: Uint8Array): Promise<Base64Bytes> {
    const key = await crypto.subtle.importKey(
      "raw",
      new Uint8Array(credSecret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign("HMAC", key, new Uint8Array(saltBytes));
    return bytesToBase64(new Uint8Array(sig));
  }

  async enroll(opts: {
    readonly accountId: string;
    readonly username: string;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
  }): Promise<DeviceAuthEnrollOutput> {
    if (this.beforeEnrollHook) {
      await this.beforeEnrollHook();
    }
    if (opts.signal?.aborted || this.cancelNextEnroll) {
      this.cancelNextEnroll = false;
      return { ok: false, code: "os_check_cancelled" };
    }
    const rawId = new Uint8Array(16);
    const secret = new Uint8Array(32);
    crypto.getRandomValues(rawId);
    crypto.getRandomValues(secret);
    const credentialIdB64 = bytesToBase64(rawId);
    this.secrets.set(credentialIdB64, secret);
    const prfOutputB64 = await this.derivePrf(secret, base64ToBytes(opts.prfSaltB64));
    return { ok: true, credentialIdB64, prfOutputB64 };
  }

  async authenticate(opts: {
    readonly credentialIdB64: Base64Bytes;
    readonly prfSaltB64: Base64Bytes;
    readonly signal?: AbortSignal;
  }): Promise<DeviceAuthAssertOutput> {
    if (opts.signal?.aborted || this.cancelNextAuth) {
      this.cancelNextAuth = false;
      return { ok: false, code: "os_check_cancelled" };
    }
    const secret = this.secrets.get(opts.credentialIdB64);
    if (!secret) return { ok: false, code: "unknown_credential" };
    const prfOutputB64 = await this.derivePrf(secret, base64ToBytes(opts.prfSaltB64));
    return { ok: true, prfOutputB64 };
  }
}
