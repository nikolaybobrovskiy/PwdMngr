import { base64ToBytes, bytesToBase64 } from "../../../generated/ak0/ClientCore/ClientCore.ts";
import { classifyA6Platform, isDeviceTestOrigin, type DeviceAuthProvider } from "./deviceAuth.ts";

// Diagnostics only: no user identity, vault, enrollment record or server calls.
export function trialAllowed(origin: string, ua: string): boolean {
  return isDeviceTestOrigin(origin) && classifyA6Platform(ua).platform === "ios-safari-pwa";
}

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Sample = { id: string; salt: string; digest: string };
type Phase = "initial" | "pending" | "ready" | "passed" | "storage";
export type TrialResult = Phase | "cleared" | "cancelled" | "failed" | "noPrf" | "mismatch";

function parse(raw: string): Sample {
  const sample = JSON.parse(raw);
  if (!sample || typeof sample.id !== "string" || !sample.id || sample.id.length > 1368 ||
      typeof sample.salt !== "string" || typeof sample.digest !== "string" ||
      base64ToBytes(sample.id).length > 1023 || base64ToBytes(sample.salt).length !== 32 ||
      base64ToBytes(sample.digest).length !== 32) throw Error("invalid_trial");
  return sample;
}

async function fingerprint(value: string): Promise<string> {
  const bytes = base64ToBytes(value);
  try {
    if (bytes.length !== 32) throw Error("invalid_trial_output");
    return bytesToBase64(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))));
  } finally { bytes.fill(0); }
}

function failure(code: string): TrialResult {
  if (code === "os_check_cancelled" || code === "os_check_not_allowed") return "cancelled";
  return code.startsWith("prf_") ? "noPrf" : "failed";
}

// Construct once at document startup. Opening the panel or toggling airplane
// mode in the same document must not count as a successful offline restart.
export function createTrial(provider: DeviceAuthProvider, storage: Store, app: boolean, online: () => boolean) {
  const key = `pwdmngr:trial:v1:${app ? "app" : "tab"}`;
  let offlineSample: string | null = null;
  let passed: string | null = null;
  try { if (!online()) offlineSample = storage.getItem(key); } catch { /* phase reports unavailable storage */ }

  function phase(): Phase {
    try {
      const raw = storage.getItem(key);
      if (raw === null) return "initial";
      parse(raw);
      if (raw === passed) return "passed";
      return raw === offlineSample && !online() ? "ready" : "pending";
    } catch { return "storage"; }
  }

  function reset(): TrialResult {
    try {
      storage.removeItem(key);
      passed = offlineSample = null;
      return storage.getItem(key) === null ? "cleared" : "storage";
    } catch { return "storage"; }
  }

  async function run(signal: AbortSignal, expected?: "initial" | "ready"): Promise<TrialResult> {
    if (signal.aborted) return "cancelled";
    const state = phase();
    if (expected && state !== expected) return state;
    try {
      if (state === "initial") {
        const salt = bytesToBase64(crypto.getRandomValues(new Uint8Array(32)));
        const result = await provider.enroll({ accountId: `trial:${crypto.randomUUID()}`,
          username: "PwdMngr Test", prfSaltB64: salt, signal });
        if (signal.aborted) return "cancelled";
        if (!result.ok) return failure(result.code);
        const digest = await fingerprint(result.prfOutputB64);
        if (signal.aborted) return "cancelled";
        const raw = JSON.stringify({ id: result.credentialIdB64, salt, digest });
        parse(raw);
        try {
          if (storage.getItem(key) !== null) return "storage";
          storage.setItem(key, raw);
          return storage.getItem(key) === raw ? "pending" : "storage";
        } catch { return "storage"; }
      }
      if (state !== "ready" || !offlineSample) return state;
      const original = offlineSample;
      const sample = parse(original);
      const result = await provider.authenticate({ credentialIdB64: sample.id, prfSaltB64: sample.salt, signal });
      if (signal.aborted) return "cancelled";
      if (!result.ok) return failure(result.code);
      const digest = await fingerprint(result.prfOutputB64);
      if (signal.aborted) return "cancelled";
      const current = phase();
      if (offlineSample !== original || current !== "ready") return current;
      if (digest !== sample.digest) return "mismatch";
      passed = original;
      return "passed";
    } catch { return signal.aborted ? "cancelled" : "failed"; }
  }
  return { app, phase, run, reset, reconnected() { offlineSample = null; } };
}
