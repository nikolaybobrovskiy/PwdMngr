import {
  base64ToBytes,
  bytesToBase64,
  type Base64Bytes,
  type ClientCore,
  type protocol_EncryptedEnvelope,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import type { FetchLike } from "../worker/vaultRuntime.ts";
import { deriveArgon2idDisposable, type KdfParams } from "./kdf.ts";

/**
 * Client-side Slice 1A registration & online sign-in adapters (A1, A21, A34, A38, A40).
 * All crypto policy, A40 password validation, username normalization, key generation,
 * HKDF domain separation, and key wrapping run synchronously inside AK0 WASM + disposable Argon2id WASM.
 */

export interface AuthSessionBundle {
  readonly accountId: string;
  readonly username: string;
  readonly isAdmin: boolean;
  readonly deviceAuthId: string;
  readonly token: string;
  readonly activeGeneration: number;
  readonly headSeq: number;
  readonly contentRevision: number;
  readonly passwordVersion: number;
  readonly vaultKeyB64: Base64Bytes;
  readonly kdfSaltB64: Base64Bytes;
  readonly kdfParams: KdfParams;
  readonly wrappedVaultKey: protocol_EncryptedEnvelope;
}

export async function registerFromInvite(opts: {
  readonly core: ClientCore;
  readonly kdfWasmSource: BufferSource | WebAssembly.Module;
  readonly apiBaseUrl: string;
  readonly inviteToken: string;
  readonly username: string;
  readonly password: string;
  readonly deviceLabel: string;
  readonly kdfParams: KdfParams;
  readonly fetchFn?: FetchLike;
}): Promise<{ readonly ok: true; readonly session: AuthSessionBundle } | { readonly ok: false; readonly code: string; readonly status?: number }> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const baseUrl = opts.apiBaseUrl.replace(/\/+$/, "");

  // A40: Validate master password locally before transmitting anything
  const pwCheck = opts.core.checkMasterPassword(opts.password);
  if (!pwCheck.ok) {
    return { ok: false, code: pwCheck.isBlocklisted ? "password_blocklisted" : "password_policy_failed" };
  }
  const normUser = opts.core.normalizeAccountUsername(opts.username);
  if (!normUser.ok) {
    return { ok: false, code: normUser.error };
  }

  const acctIdRes = opts.core.generateNewUuid();
  const saltRes = opts.core.generateNewKdfSalt();
  const vkRes = opts.core.generateNewVaultKey();
  if (!acctIdRes.ok || !saltRes.ok || !vkRes.ok) {
    return { ok: false, code: "rng_failed" };
  }
  const accountId = acctIdRes.value;
  const kdfSaltB64 = saltRes.value;
  const vaultKeyB64 = vkRes.value;

  const kdf = await deriveArgon2idDisposable(
    opts.kdfWasmSource,
    opts.password,
    base64ToBytes(kdfSaltB64),
    opts.kdfParams,
  );
  const kdfOutB64 = bytesToBase64(kdf.key);
  kdf.key.fill(0);

  const kekRes = opts.core.deriveAccountKek(kdfOutB64, accountId);
  const verifierRes = opts.core.deriveAccountAuthVerifier(kdfOutB64, accountId);
  if (!kekRes.ok || !verifierRes.ok) return { ok: false, code: "kdf_derive_failed" };

  const wrappedRes = opts.core.wrapAccountVaultKey(kekRes.value, accountId, 1, vaultKeyB64);
  if (!wrappedRes.ok) return { ok: false, code: "wrap_key_failed" };

  const resp = await fetchFn(`${baseUrl}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: opts.inviteToken,
      accountId,
      username: normUser.value,
      kdfSalt: kdfSaltB64,
      kdfMemoryKib: opts.kdfParams.memoryKib,
      kdfIterations: opts.kdfParams.iterations,
      kdfParallelism: opts.kdfParams.parallelism,
      authVerifier: verifierRes.value,
      wrappedVaultKey: wrappedRes.value,
      deviceLabel: opts.deviceLabel,
    }),
  });
  const body = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!resp.ok) {
    return { ok: false, status: resp.status, code: String(body.code ?? "register_failed") };
  }

  return {
    ok: true,
    session: {
      accountId: String(body.accountId),
      username: String(body.username),
      isAdmin: Boolean(body.isAdmin),
      deviceAuthId: String(body.deviceAuthId),
      token: String(body.token),
      activeGeneration: Number(body.activeGeneration),
      headSeq: Number(body.headSeq),
      contentRevision: Number(body.contentRevision),
      passwordVersion: Number(body.passwordVersion),
      vaultKeyB64,
      kdfSaltB64,
      kdfParams: opts.kdfParams,
      wrappedVaultKey: wrappedRes.value,
    },
  };
}

export async function signInOnline(opts: {
  readonly core: ClientCore;
  readonly kdfWasmSource: BufferSource | WebAssembly.Module;
  readonly apiBaseUrl: string;
  readonly username: string;
  readonly password: string;
  readonly deviceLabel: string;
  readonly fetchFn?: FetchLike;
}): Promise<{ readonly ok: true; readonly session: AuthSessionBundle } | { readonly ok: false; readonly code: string; readonly status?: number }> {
  const fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  const baseUrl = opts.apiBaseUrl.replace(/\/+$/, "");

  const paramResp = await fetchFn(`${baseUrl}/api/auth/kdf-params`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: opts.username }),
  });
  const paramsBody = (await paramResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!paramResp.ok) {
    return { ok: false, status: paramResp.status, code: String(paramsBody.code ?? "kdf_params_failed") };
  }

  const accountId = String(paramsBody.accountId);
  const kdfSaltB64 = String(paramsBody.kdfSalt);
  const kdfParams: KdfParams = {
    memoryKib: Number(paramsBody.kdfMemoryKib),
    iterations: Number(paramsBody.kdfIterations),
    parallelism: Number(paramsBody.kdfParallelism),
  };

  const kdf = await deriveArgon2idDisposable(
    opts.kdfWasmSource,
    opts.password,
    base64ToBytes(kdfSaltB64),
    kdfParams,
  );
  const kdfOutB64 = bytesToBase64(kdf.key);
  kdf.key.fill(0);

  const kekRes = opts.core.deriveAccountKek(kdfOutB64, accountId);
  const verifierRes = opts.core.deriveAccountAuthVerifier(kdfOutB64, accountId);
  if (!kekRes.ok || !verifierRes.ok) return { ok: false, code: "kdf_derive_failed" };

  const loginResp = await fetchFn(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      accountId,
      authVerifier: verifierRes.value,
      deviceLabel: opts.deviceLabel,
    }),
  });
  const body = (await loginResp.json().catch(() => ({}))) as Record<string, unknown>;
  if (!loginResp.ok) {
    return { ok: false, status: loginResp.status, code: String(body.code ?? "login_failed") };
  }

  const passwordVersion = Number(body.passwordVersion);
  const wrappedVaultKey = body.wrappedVaultKey as protocol_EncryptedEnvelope;
  const unwrapped = opts.core.unwrapAccountVaultKey(
    kekRes.value,
    accountId,
    passwordVersion,
    wrappedVaultKey,
  );
  if (!unwrapped.ok) {
    return { ok: false, code: "vault_key_unwrap_failed" };
  }

  return {
    ok: true,
    session: {
      accountId,
      username: String(body.username),
      isAdmin: Boolean(body.isAdmin),
      deviceAuthId: String(body.deviceAuthId),
      token: String(body.token),
      activeGeneration: Number(body.activeGeneration),
      headSeq: Number(body.headSeq),
      contentRevision: Number(body.contentRevision),
      passwordVersion,
      vaultKeyB64: unwrapped.value,
      kdfSaltB64,
      kdfParams,
      wrappedVaultKey,
    },
  };
}
