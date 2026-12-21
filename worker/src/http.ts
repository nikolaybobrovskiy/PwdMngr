import type {
  protocol_OpTicket,
  protocol_StatusSnapshot,
} from "../../generated/ak0/WorkerCore/WorkerCore.ts";
import type { WorkerEnv } from "./types.ts";

export const MAX_DATA_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_CONTROL_BODY_BYTES = 64 * 1024;
export const OUTCOME_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days (§4)
export const MAX_CAS_RETRIES = 6;

export interface AccountRow {
  account_id: string;
  username: string;
  auth_verifier_hash: string;
  auth_salt: string;
  kdf_salt: string;
  kdf_memory_kib: number;
  kdf_iterations: number;
  kdf_parallelism: number;
  wrapped_vault_key_nonce: string;
  wrapped_vault_key_ct: string;
  enabled: number;
  is_admin: number;
  active_generation: number;
  head_seq: number;
  content_revision: number;
  password_version: number;
  active_restore_op_id: string | null;
  last_pw_change_op_id: string | null;
  last_backup_gen: number;
  last_backup_covered_seq: number;
  last_backup_at?: string | null;
  last_backup_created_at?: string | null;
  last_restore_at?: string | null;
  last_restore_source_created_at?: string | null;
}

export interface AuthContext {
  readonly accountId: string;
  readonly deviceAuthId: string;
  readonly account: AccountRow | null;
  readonly hasDeviceRow: boolean;
  readonly statusSnapshot: protocol_StatusSnapshot;
}

export interface RouteResult {
  readonly response: Response;
  readonly code: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s);
}

export function isValidTicketShape(t: unknown): t is protocol_OpTicket {
  if (!t || typeof t !== "object") return false;
  const x = t as Record<string, unknown>;
  return (
    typeof x.accountId === "string" &&
    typeof x.opId === "string" &&
    (x.opKind === "Restore" || x.opKind === "PasswordChange") &&
    typeof x.baseGeneration === "number" &&
    typeof x.baseContentRevision === "number" &&
    typeof x.basePasswordVersion === "number" &&
    typeof x.expiresAt === "string"
  );
}

export function nowDate(env: WorkerEnv): Date {
  return env.now ? env.now() : new Date();
}

export function isoUtc(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function corsHeaders(env: WorkerEnv): Record<string, string> {
  const origin = env.CORS_ORIGIN ?? "*";
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

export function jsonResponse(
  env: WorkerEnv,
  status: number,
  body: unknown,
  code: string,
): RouteResult {
  return {
    code,
    response: new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        ...corsHeaders(env),
      },
    }),
  };
}

export async function readBoundedJson<T>(
  request: Request,
  maxBytes: number,
): Promise<
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly status: number; readonly code: string }
> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
      return { ok: false, status: 413, code: "PAYLOAD_TOO_LARGE" };
    }
  }
  const reader = request.body?.getReader();
  if (!reader) {
    return { ok: false, status: 400, code: "EMPTY_BODY" };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false, status: 413, code: "PAYLOAD_TOO_LARGE" };
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(merged);
    return { ok: true, data: JSON.parse(text) as T };
  } catch {
    return { ok: false, status: 400, code: "INVALID_JSON" };
  }
}
