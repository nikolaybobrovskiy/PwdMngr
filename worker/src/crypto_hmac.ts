import type { protocol_OpTicket } from "../../generated/ak0/WorkerCore/WorkerCore.ts";

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const pad = (4 - (text.length % 4)) % 4;
  const b64 = text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", enc.encode(text));
  return toHex(new Uint8Array(digest));
}

export function generateRandomHex(numBytes: number): string {
  const buf = new Uint8Array(numBytes);
  globalThis.crypto.getRandomValues(buf);
  return toHex(buf);
}

export function generateOpaqueToken(numBytes = 32): string {
  const buf = new Uint8Array(numBytes);
  globalThis.crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

/**
 * Derive a salted one-way server hash of the client-computed authVerifier using HMAC-SHA256.
 * Verified via constant-time `crypto.subtle.verify`.
 */
export async function hashAuthVerifier(authVerifier: string, authSaltHex: string): Promise<string> {
  return hmacSignString(authSaltHex, "pwdmngr:v1:auth-verifier-store", authVerifier);
}

export async function verifyAuthVerifier(
  authVerifier: string,
  authSaltHex: string,
  storedHash: string,
): Promise<boolean> {
  if (typeof authVerifier !== "string" || authVerifier.length === 0) return false;
  return hmacVerifyString(authSaltHex, "pwdmngr:v1:auth-verifier-store", authVerifier, storedHash);
}

async function hmacSignString(secret: string, domain: string, payload: string): Promise<string> {
  const key = await importHmacKey(secret);
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, enc.encode(`${domain}|${payload}`));
  return toBase64Url(new Uint8Array(sig));
}

async function hmacVerifyString(
  secret: string,
  domain: string,
  payload: string,
  sigB64Url: string,
): Promise<boolean> {
  const sigBytes = fromBase64Url(sigB64Url);
  if (!sigBytes) return false;
  const key = await importHmacKey(secret);
  return globalThis.crypto.subtle.verify("HMAC", key, sigBytes, enc.encode(`${domain}|${payload}`));
}

export interface DeviceTokenClaims {
  readonly accountId: string;
  readonly deviceAuthId: string;
  readonly passwordVersion: number;
  readonly nonce: string;
}

/**
 * Mint an HMAC-authenticated bearer device token.
 * Carrying signed (accountId, deviceAuthId, passwordVersion) lets /api/status look up
 * A20 account_deletion_markers and A21 device_revocation_markers safely without allowing
 * unauthenticated callers to probe arbitrary IDs.
 */
export async function mintDeviceToken(
  secret: string,
  accountId: string,
  deviceAuthId: string,
  passwordVersion: number,
): Promise<{ readonly token: string; readonly tokenHash: string }> {
  const rnd = new Uint8Array(18);
  globalThis.crypto.getRandomValues(rnd);
  const claims: DeviceTokenClaims = {
    accountId,
    deviceAuthId,
    passwordVersion,
    nonce: toBase64Url(rnd),
  };
  const payloadB64 = toBase64Url(enc.encode(JSON.stringify(claims)));
  const sig = await hmacSignString(secret, "pwdmngr:v1:device-token", payloadB64);
  const token = `${payloadB64}.${sig}`;
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash };
}

export async function verifyDeviceToken(
  secret: string,
  token: string,
): Promise<{ readonly claims: DeviceTokenClaims; readonly tokenHash: string } | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return null;
  const payloadB64 = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const ok = await hmacVerifyString(secret, "pwdmngr:v1:device-token", payloadB64, sig);
  if (!ok) return null;
  const raw = fromBase64Url(payloadB64);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(dec.decode(raw)) as Partial<DeviceTokenClaims>;
    if (
      typeof parsed.accountId !== "string" ||
      typeof parsed.deviceAuthId !== "string" ||
      typeof parsed.passwordVersion !== "number" ||
      typeof parsed.nonce !== "string"
    ) {
      return null;
    }
    return {
      claims: {
        accountId: parsed.accountId,
        deviceAuthId: parsed.deviceAuthId,
        passwordVersion: parsed.passwordVersion,
        nonce: parsed.nonce,
      },
      tokenHash: await sha256Hex(token),
    };
  } catch {
    return null;
  }
}

function canonicalTicketPayload(ticket: protocol_OpTicket): string {
  return JSON.stringify([
    ticket.accountId,
    ticket.opId,
    ticket.opKind,
    ticket.baseGeneration,
    ticket.baseContentRevision,
    ticket.basePasswordVersion,
    ticket.expiresAt,
  ]);
}

export async function signOpTicket(secret: string, ticket: protocol_OpTicket): Promise<string> {
  return hmacSignString(secret, "pwdmngr:v1:op-ticket", canonicalTicketPayload(ticket));
}

export async function verifyOpTicket(
  secret: string,
  ticket: protocol_OpTicket,
  signature: string,
): Promise<boolean> {
  if (typeof signature !== "string" || signature.length === 0) return false;
  return hmacVerifyString(secret, "pwdmngr:v1:op-ticket", canonicalTicketPayload(ticket), signature);
}
