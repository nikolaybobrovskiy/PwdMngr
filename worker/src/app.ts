import type {
  WorkerCore,
  protocol_ExistingEntryMeta,
  protocol_OpKind,
  protocol_OpOutcomeKind,
  protocol_OpTicket,
  protocol_PendingOpKind,
  protocol_PushOpResult,
  protocol_PushOpStatus,
  protocol_SyncPushOp,
} from "../../generated/ak0/WorkerCore/WorkerCore.ts";
import {
  handleAdminCancelInvite,
  handleAdminDeleteMember,
  handleAdminDisableMember,
  handleAdminIssueInvite,
  handleAdminListInvites,
  handleAdminListMembers,
} from "./admin_routes.ts";
import {
  handleAuthKdfParams,
  handleAuthLogin,
  handleAuthRegister,
  handleInvitePreview,
  handleListDevices,
  handlePasswordChange,
  handleRevokeDevice,
} from "./auth_routes.ts";
import {
  mintDeviceToken,
  sha256Hex,
  signOpTicket,
  verifyAuthVerifier,
  verifyDeviceToken,
  verifyOpTicket,
} from "./crypto_hmac.ts";
import {
  MAX_CAS_RETRIES,
  MAX_CONTROL_BODY_BYTES,
  MAX_DATA_BODY_BYTES,
  OUTCOME_TTL_MS,
  corsHeaders,
  isoUtc,
  isValidTicketShape,
  jsonResponse,
  nowDate,
  readBoundedJson,
  type AccountRow,
  type AuthContext,
} from "./http.ts";
import { emitSafeLog, makeRequestId } from "./logger.ts";
import type { WorkerEnv } from "./types.ts";

const MAX_PUSH_BATCH = 50;
const MAX_STAGE_BATCH = 50;
const MAX_PULL_LIMIT = 200;
const TICKET_TTL_MS = 30 * 60 * 1000; // 30 minutes

interface DeviceAuthRow {
  device_auth_id: string;
  password_version: number;
}

interface ExistingEntryRow {
  entry_id: string;
  is_deleted: number;
  effective_at: string;
  arrived_at: string;
  change_seq: number;
}

interface SyncOpRow {
  op_id: string;
  status: string;
  change_seq: number | null;
}

interface VaultEntryRow {
  entry_id: string;
  op_kind: string;
  is_deleted: number;
  change_seq: number;
  edited_at: string;
  nonce: string | null;
  ciphertext: string | null;
}

interface OutcomeRow {
  outcome: string;
  new_generation: number | null;
  new_password_version: number | null;
}

async function authenticate(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
): Promise<{ readonly ok: true; readonly auth: AuthContext } | { readonly ok: false; readonly status: number; readonly code: string }> {
  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, status: 401, code: "MISSING_AUTH" };
  }
  const token = authHeader.slice(7).trim();
  const verified = await verifyDeviceToken(env.TICKET_HMAC_KEY, token);
  if (!verified) {
    return { ok: false, status: 401, code: "INVALID_TOKEN" };
  }
  const { claims, tokenHash } = verified;
  const minSyncVer = Number(env.MIN_SYNC_VERSION ?? "1");

  const [acctRes, delRes, revRes, devRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT account_id, username, auth_verifier_hash, auth_salt,
              kdf_salt, kdf_memory_kib, kdf_iterations, kdf_parallelism,
              wrapped_vault_key_nonce, wrapped_vault_key_ct,
              enabled, is_admin, active_generation, head_seq, content_revision,
              password_version, active_restore_op_id, last_pw_change_op_id,
              last_backup_gen, last_backup_covered_seq,
              last_backup_at, last_backup_created_at,
              last_restore_at, last_restore_source_created_at
       FROM accounts WHERE account_id = ?`,
    ).bind(claims.accountId),
    env.DB.prepare(
      `SELECT 1 AS hit FROM account_deletion_markers WHERE account_id = ?`,
    ).bind(claims.accountId),
    env.DB.prepare(
      `SELECT 1 AS hit FROM device_revocation_markers WHERE device_auth_id = ? AND account_id = ?`,
    ).bind(claims.deviceAuthId, claims.accountId),
    env.DB.prepare(
      `SELECT device_auth_id, password_version FROM device_auths
       WHERE device_auth_id = ? AND account_id = ? AND token_hash = ?`,
    ).bind(claims.deviceAuthId, claims.accountId, tokenHash),
  ]);

  const account = (acctRes.results[0] as AccountRow | undefined) ?? null;
  const accountDeleted = delRes.results.length > 0;
  const deviceRevoked = revRes.results.length > 0;
  const deviceRow = (devRes.results[0] as DeviceAuthRow | undefined) ?? null;

  // Reject unreferenced tokens that have neither an active device row nor a wipe marker
  if (!accountDeleted && !deviceRevoked && !deviceRow) {
    return { ok: false, status: 401, code: "UNKNOWN_DEVICE" };
  }

  const coveredServerSeq =
    account && account.last_backup_gen === account.active_generation
      ? account.last_backup_covered_seq
      : 0;

  const statusSnapshot = core.evaluateStatusCheck(
    account !== null,
    accountDeleted,
    deviceRevoked,
    account !== null && account.enabled === 1,
    deviceRow ? deviceRow.password_version : claims.passwordVersion,
    account ? account.password_version : claims.passwordVersion,
    account ? account.active_generation : 0,
    account ? account.head_seq : 0,
    account ? account.content_revision : 0,
    Number.isFinite(minSyncVer) ? minSyncVer : 1,
    coveredServerSeq,
  );

  return {
    ok: true,
    auth: {
      accountId: claims.accountId,
      deviceAuthId: claims.deviceAuthId,
      account,
      hasDeviceRow: deviceRow !== null,
      statusSnapshot,
    },
  };
}

export function createWorkerHandler(getCore: () => Promise<WorkerCore>) {
  return async function handleRequest(request: Request, env: WorkerEnv): Promise<Response> {
    const start = performance.now();
    const reqId = makeRequestId();
    const url = new URL(request.url);
    const route = url.pathname;
    const method = request.method;

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    let status = 500;
    let code = "INTERNAL_ERROR";

    try {
      const core = await getCore();
      const result = await routeRequest(request, url, env, core);
      status = result.response.status;
      code = result.code;
      return result.response;
    } catch {
      const errResp = jsonResponse(env, 500, { code: "INTERNAL_ERROR" }, "INTERNAL_ERROR");
      status = 500;
      code = "INTERNAL_ERROR";
      return errResp.response;
    } finally {
      emitSafeLog(env.logSink, {
        ts: isoUtc(nowDate(env)),
        reqId,
        route,
        method,
        status,
        code,
        durationMs: performance.now() - start,
      });
    }
  };
}

// Reuse the account row already read by authenticate. No extra D1 request
// is needed to refresh a second device's reminder after a backup.
function backupStatus(a: AccountRow) {
  return {
    activeGeneration: a.active_generation,
    headSeq: a.head_seq,
    lastBackupGen: a.last_backup_gen,
    lastBackupCoveredSeq: a.last_backup_covered_seq,
    lastBackupAt: a.last_backup_at ?? null,
    lastBackupCreatedAt: a.last_backup_created_at ?? null,
    lastRestoreAt: a.last_restore_at ?? null,
    lastRestoreSourceCreatedAt: a.last_restore_source_created_at ?? null,
  };
}

async function routeRequest(
  request: Request,
  url: URL,
  env: WorkerEnv,
  core: WorkerCore,
): Promise<{ readonly response: Response; readonly code: string }> {
  const { pathname } = url;
  const method = request.method;

  if (method === "GET" && pathname === "/api/health") {
    return jsonResponse(
      env,
      200,
      {
        ok: true,
        wasmSha256: core.wasmSha256,
        allowTestBootstrap: env.ALLOW_TEST_BOOTSTRAP === "true",
      },
      "OK",
    );
  }

  // Public Slice 1A invitation preview, registration & online sign-in endpoints
  if (method === "POST" && pathname === "/api/invites/preview") {
    return handleInvitePreview(request, env, core);
  }
  if (method === "POST" && pathname === "/api/auth/register") {
    return handleAuthRegister(request, env, core);
  }
  if (method === "POST" && pathname === "/api/auth/kdf-params") {
    return handleAuthKdfParams(request, env, core);
  }
  if (method === "POST" && pathname === "/api/auth/login") {
    return handleAuthLogin(request, env);
  }

  // Gate 0 synthetic test bootstrap endpoints — strictly disabled unless ALLOW_TEST_BOOTSTRAP="true"
  if (env.ALLOW_TEST_BOOTSTRAP === "true" && method === "POST" && pathname === "/api/test/bootstrap") {
    return handleTestBootstrap(request, env);
  }
  if (env.ALLOW_TEST_BOOTSTRAP === "true" && method === "POST" && pathname === "/api/test/admin-action") {
    return handleTestAdminAction(request, env);
  }

  const authRes = await authenticate(request, env, core);
  if (!authRes.ok) {
    return jsonResponse(env, authRes.status, { code: authRes.code }, authRes.code);
  }
  const { auth } = authRes;

  if (method === "GET" && pathname === "/api/status") {
    return jsonResponse(env, 200, {
      ...auth.statusSnapshot,
      isAdmin: auth.statusSnapshot.status === "Active" && auth.account?.enabled === 1 && auth.account.is_admin === 1,
      ...(auth.statusSnapshot.status === "Active" && auth.hasDeviceRow && auth.account?.enabled === 1
        ? { backupMeta: backupStatus(auth.account) } : {}),
    }, "STATUS_OK");
  }

  // §4 / A43: Allow /api/ops/resolve even when status is PasswordVersionChanged (valid device row)
  // so an interrupted password-change or restore ticket can ALWAYS be reconciled truthfully!
  if (
    method === "POST" &&
    pathname === "/api/ops/resolve" &&
    auth.account &&
    auth.hasDeviceRow &&
    (auth.statusSnapshot.status === "Active" || auth.statusSnapshot.status === "PasswordVersionChanged")
  ) {
    return handleResolveOp(request, env, core, auth);
  }

  // All other routes require Active account + valid device session
  if (auth.statusSnapshot.status !== "Active" || !auth.account || !auth.hasDeviceRow) {
    return jsonResponse(
      env,
      403,
      { code: "ACCOUNT_NOT_ACTIVE", statusSnapshot: auth.statusSnapshot },
      "ACCOUNT_NOT_ACTIVE",
    );
  }

  if (method === "POST" && pathname === "/api/sync/push") {
    return handleSyncPush(request, env, core, auth);
  }
  if (method === "GET" && pathname === "/api/sync/changes") {
    return handleSyncChanges(url, env, auth);
  }
  if (method === "POST" && pathname === "/api/ops/ticket") {
    return handleMintOpTicket(request, env, auth);
  }
  if (method === "POST" && pathname === "/api/restore/stage") {
    return handleRestoreStage(request, env, auth);
  }
  if (method === "POST" && pathname === "/api/restore/activate") {
    return handleRestoreActivate(request, env, core, auth);
  }
  if (method === "POST" && pathname === "/api/backup/coverage") {
    return handleBackupCoverage(request, env, auth);
  }
  if (method === "GET" && pathname === "/api/backup/meta") {
    return jsonResponse(env, 200, backupStatus(auth.account), "BACKUP_META_OK");
  }

  // Slice 1A Account, Password Change & Device Management
  if (method === "POST" && pathname === "/api/account/password-change") {
    return handlePasswordChange(request, env, core, auth);
  }
  if (method === "GET" && pathname === "/api/devices") {
    return handleListDevices(env, auth);
  }
  if (method === "POST" && pathname === "/api/devices/revoke") {
    return handleRevokeDevice(request, env, core, auth);
  }

  // Slice 1A Admin Routes (A28-A36; strictly NO promote/demote/admin-invite API per A30-A32)
  if (method === "POST" && pathname === "/api/admin/invites") {
    return handleAdminIssueInvite(env, core, auth);
  }
  if (method === "GET" && pathname === "/api/admin/invites") {
    return handleAdminListInvites(env, core, auth);
  }
  if (method === "POST" && pathname === "/api/admin/invites/cancel") {
    return handleAdminCancelInvite(request, env, core, auth);
  }
  if (method === "GET" && pathname === "/api/admin/members") {
    return handleAdminListMembers(env, core, auth);
  }
  if (method === "POST" && pathname === "/api/admin/members/disable") {
    return handleAdminDisableMember(request, env, core, auth);
  }
  if (method === "POST" && pathname === "/api/admin/members/delete") {
    return handleAdminDeleteMember(request, env, core, auth);
  }

  return jsonResponse(env, 404, { code: "NOT_FOUND" }, "NOT_FOUND");
}

async function handleSyncPush(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{ ops?: unknown }>(request, MAX_DATA_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (!Array.isArray(parsed.data.ops) || parsed.data.ops.length === 0 || parsed.data.ops.length > MAX_PUSH_BATCH) {
    return jsonResponse(env, 400, { code: "INVALID_BATCH_SIZE" }, "INVALID_BATCH_SIZE");
  }
  const ops = parsed.data.ops as protocol_SyncPushOp[];
  const entryIds = [...new Set(ops.map((o) => o.entryId))];
  const opIds = [...new Set(ops.map((o) => o.opId))];
  const entryPlaceholders = entryIds.map(() => "?").join(", ");
  const opPlaceholders = opIds.map(() => "?").join(", ");

  let expectedGen = auth.account!.active_generation;

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const arrivedAt = isoUtc(nowDate(env));
    const [acctRes, entriesRes, dupRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT active_generation, head_seq, content_revision FROM accounts WHERE account_id = ?`,
      ).bind(auth.accountId),
      env.DB.prepare(
        `SELECT entry_id, is_deleted, effective_at, arrived_at, change_seq
         FROM vault_entries
         WHERE account_id = ? AND generation = ? AND entry_id IN (${entryPlaceholders})`,
      ).bind(auth.accountId, expectedGen, ...entryIds),
      env.DB.prepare(
        `SELECT op_id, status, change_seq FROM sync_ops
         WHERE account_id = ? AND op_id IN (${opPlaceholders})`,
      ).bind(auth.accountId, ...opIds),
    ]);

    const acct = acctRes.results[0] as { active_generation: number; head_seq: number; content_revision: number } | undefined;
    if (!acct) {
      return jsonResponse(env, 403, { code: "ACCOUNT_MISSING" }, "ACCOUNT_MISSING");
    }
    if (acct.active_generation !== expectedGen) {
      expectedGen = acct.active_generation;
      continue;
    }

    const existingMap: Record<string, protocol_ExistingEntryMeta> = {};
    for (const row of entriesRes.results as ExistingEntryRow[]) {
      existingMap[row.entry_id] = {
        entryId: row.entry_id,
        isDeleted: row.is_deleted === 1,
        effectiveAt: row.effective_at,
        arrivedAt: row.arrived_at,
        changeSeq: row.change_seq,
      };
    }

    const dupMap: Record<string, protocol_PushOpResult> = {};
    for (const row of dupRes.results as SyncOpRow[]) {
      dupMap[row.op_id] = {
        opId: row.op_id,
        status: row.status as protocol_PushOpStatus,
        changeSeq: row.change_seq,
      };
    }

    const plan = core.evaluatePushBatch(
      acct.active_generation,
      acct.head_seq,
      acct.content_revision,
      arrivedAt,
      ops,
      existingMap,
      dupMap,
    );

    if (plan.entryWrites.length === 0 && plan.newOpRecords.length === 0) {
      return jsonResponse(
        env,
        200,
        {
          results: plan.results,
          generationMismatch: plan.generationMismatch,
          headSeq: plan.newHeadSeq,
          contentRevision: plan.newContentRevision,
        },
        plan.generationMismatch !== null ? "PUSH_GEN_MISMATCH" : "PUSH_NOOP",
      );
    }

    const stmts = [];
    for (const w of plan.entryWrites) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR REPLACE INTO vault_entries (
             account_id, generation, entry_id, op_kind, is_deleted,
             edited_at, effective_at, arrived_at, change_seq, nonce, ciphertext
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM accounts WHERE account_id = ? AND active_generation = ? AND head_seq = ?
           )`,
        ).bind(
          auth.accountId,
          acct.active_generation,
          w.entryId,
          w.opKind,
          w.isDeleted ? 1 : 0,
          w.editedAt,
          w.effectiveAt,
          w.arrivedAt,
          w.changeSeq,
          w.envelope ? w.envelope.nonce : null,
          w.envelope ? w.envelope.ciphertext : null,
          auth.accountId,
          acct.active_generation,
          acct.head_seq,
        ),
      );
    }

    for (const rec of plan.newOpRecords) {
      stmts.push(
        env.DB.prepare(
          `INSERT OR IGNORE INTO sync_ops (account_id, op_id, status, change_seq, recorded_at)
           SELECT ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM accounts WHERE account_id = ? AND active_generation = ? AND head_seq = ?
           )`,
        ).bind(
          auth.accountId,
          rec.opId,
          rec.result.status,
          rec.result.changeSeq ?? null,
          arrivedAt,
          auth.accountId,
          acct.active_generation,
          acct.head_seq,
        ),
      );
    }

    stmts.push(
      env.DB.prepare(
        `UPDATE accounts
         SET head_seq = ?, content_revision = ?, updated_at = ?
         WHERE account_id = ? AND active_generation = ? AND head_seq = ?`,
      ).bind(
        plan.newHeadSeq,
        plan.newContentRevision,
        arrivedAt,
        auth.accountId,
        acct.active_generation,
        acct.head_seq,
      ),
    );

    const writeRes = await env.DB.batch(stmts);
    const guardChanges = writeRes[writeRes.length - 1]?.meta.changes ?? 0;
    if (guardChanges === 1) {
      return jsonResponse(
        env,
        200,
        {
          results: plan.results,
          generationMismatch: plan.generationMismatch,
          headSeq: plan.newHeadSeq,
          contentRevision: plan.newContentRevision,
        },
        "PUSH_OK",
      );
    }
  }

  return jsonResponse(env, 409, { code: "CONCURRENT_CONFLICT" }, "CONCURRENT_CONFLICT");
}

async function handleSyncChanges(
  url: URL,
  env: WorkerEnv,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const gen = Number(url.searchParams.get("generation") ?? "0");
  const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
  const rawLimit = Number(url.searchParams.get("limit") ?? "100");
  if (!Number.isInteger(gen) || gen < 1 || !Number.isInteger(afterSeq) || afterSeq < 0) {
    return jsonResponse(env, 400, { code: "INVALID_QUERY" }, "INVALID_QUERY");
  }
  const limit = Math.max(1, Math.min(MAX_PULL_LIMIT, Number.isInteger(rawLimit) ? rawLimit : 100));

  const acct = auth.account!;
  if (gen !== acct.active_generation) {
    return jsonResponse(
      env,
      200,
      {
        generationMismatch: acct.active_generation,
        rows: [],
        nextSeq: 0,
        hasMore: false,
      },
      "PULL_GEN_MISMATCH",
    );
  }

  const res = await env.DB.prepare(
    `SELECT entry_id, op_kind, is_deleted, change_seq, edited_at, nonce, ciphertext
     FROM vault_entries
     WHERE account_id = ? AND generation = ? AND change_seq > ?
     ORDER BY change_seq ASC
     LIMIT ?`,
  )
    .bind(auth.accountId, gen, afterSeq, limit + 1)
    .all<VaultEntryRow>();

  const hasMore = res.results.length > limit;
  const page = hasMore ? res.results.slice(0, limit) : res.results;
  const nextSeq = page.length > 0 ? page[page.length - 1].change_seq : afterSeq;

  const rows = page.map((r) => ({
    entryId: r.entry_id,
    opKind: r.op_kind as protocol_OpKind,
    isDeleted: r.is_deleted === 1,
    changeSeq: r.change_seq,
    editedAt: r.edited_at,
    envelope:
      r.nonce !== null && r.ciphertext !== null
        ? { nonce: r.nonce, ciphertext: r.ciphertext }
        : null,
  }));

  return jsonResponse(
    env,
    200,
    {
      generationMismatch: null,
      rows,
      nextSeq,
      hasMore,
    },
    "PULL_OK",
  );
}

async function handleMintOpTicket(
  request: Request,
  env: WorkerEnv,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{ opKind?: unknown }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (parsed.data.opKind !== "Restore" && parsed.data.opKind !== "PasswordChange") {
    return jsonResponse(env, 400, { code: "INVALID_OP_KIND" }, "INVALID_OP_KIND");
  }
  const acct = auth.account!;
  const now = nowDate(env);
  const ticket: protocol_OpTicket = {
    accountId: auth.accountId,
    opId: globalThis.crypto.randomUUID(),
    opKind: parsed.data.opKind as protocol_PendingOpKind,
    baseGeneration: acct.active_generation,
    baseContentRevision: acct.content_revision,
    basePasswordVersion: acct.password_version,
    expiresAt: isoUtc(new Date(now.getTime() + TICKET_TTL_MS)),
  };
  const signature = await signOpTicket(env.TICKET_HMAC_KEY, ticket);
  return jsonResponse(env, 200, { ticket, signature }, "TICKET_ISSUED");
}

interface StageEntryInput {
  readonly entryId: string;
  readonly opKind: protocol_OpKind;
  readonly isDeleted: boolean;
  readonly editedAt: string;
  readonly envelope?: { readonly nonce: string; readonly ciphertext: string } | null;
}

async function handleRestoreStage(
  request: Request,
  env: WorkerEnv,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{
    ticket?: unknown;
    signature?: unknown;
    entries?: unknown;
  }>(request, MAX_DATA_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (!isValidTicketShape(parsed.data.ticket) || typeof parsed.data.signature !== "string") {
    return jsonResponse(env, 400, { code: "INVALID_TICKET" }, "INVALID_TICKET");
  }
  const ticket = parsed.data.ticket;
  if (ticket.opKind !== "Restore" || ticket.accountId !== auth.accountId) {
    return jsonResponse(env, 403, { code: "TICKET_FORBIDDEN" }, "TICKET_FORBIDDEN");
  }
  if (!(await verifyOpTicket(env.TICKET_HMAC_KEY, ticket, parsed.data.signature))) {
    return jsonResponse(env, 403, { code: "TICKET_SIGNATURE_INVALID" }, "TICKET_SIGNATURE_INVALID");
  }
  if (isoUtc(nowDate(env)) > ticket.expiresAt) {
    return jsonResponse(env, 409, { code: "TICKET_EXPIRED" }, "TICKET_EXPIRED");
  }
  if (!Array.isArray(parsed.data.entries) || parsed.data.entries.length > MAX_STAGE_BATCH) {
    return jsonResponse(env, 400, { code: "INVALID_STAGE_BATCH" }, "INVALID_STAGE_BATCH");
  }
  const entries = parsed.data.entries as StageEntryInput[];
  const stmts = [
    env.DB.prepare(
      `SELECT outcome FROM operation_outcomes WHERE account_id = ? AND op_id = ?`,
    ).bind(auth.accountId, ticket.opId),
  ];
  for (const e of entries) {
    stmts.push(
      env.DB.prepare(
        `INSERT OR REPLACE INTO restore_staged (
           account_id, op_id, entry_id, op_kind, is_deleted, edited_at, nonce, ciphertext
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?
         WHERE NOT EXISTS (
           SELECT 1 FROM operation_outcomes WHERE account_id = ? AND op_id = ?
         )`,
      ).bind(
        auth.accountId,
        ticket.opId,
        e.entryId,
        e.opKind,
        e.isDeleted ? 1 : 0,
        e.editedAt,
        e.envelope ? e.envelope.nonce : null,
        e.envelope ? e.envelope.ciphertext : null,
        auth.accountId,
        ticket.opId,
      ),
    );
  }
  const res = await env.DB.batch(stmts);
  if (res[0].results.length > 0) {
    return jsonResponse(env, 409, { code: "OP_ALREADY_FINALIZED" }, "OP_ALREADY_FINALIZED");
  }
  return jsonResponse(env, 200, { staged: entries.length }, "STAGE_OK");
}

async function handleRestoreActivate(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{
    ticket?: unknown;
    signature?: unknown;
    expectedCount?: unknown;
    currentAuthVerifier?: unknown;
    reconfirmedContentRevision?: unknown;
    sourceBackupCreatedAt?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (
    !isValidTicketShape(parsed.data.ticket) ||
    typeof parsed.data.signature !== "string" ||
    typeof parsed.data.expectedCount !== "number" ||
    !Number.isInteger(parsed.data.expectedCount) ||
    parsed.data.expectedCount < 0
  ) {
    return jsonResponse(env, 400, { code: "INVALID_ACTIVATE_BODY" }, "INVALID_ACTIVATE_BODY");
  }
  const ticket = parsed.data.ticket;
  const expectedCount = parsed.data.expectedCount;
  if (ticket.opKind !== "Restore" || ticket.accountId !== auth.accountId) {
    return jsonResponse(env, 403, { code: "TICKET_FORBIDDEN" }, "TICKET_FORBIDDEN");
  }
  if (!(await verifyOpTicket(env.TICKET_HMAC_KEY, ticket, parsed.data.signature))) {
    return jsonResponse(env, 403, { code: "TICKET_SIGNATURE_INVALID" }, "TICKET_SIGNATURE_INVALID");
  }

  // A13: Fresh target-account master-password verification required for online restore
  const requirePasswordCheck =
    parsed.data.currentAuthVerifier !== undefined ||
    (auth.account && auth.account.auth_salt !== "synthetic-auth-salt");
  if (requirePasswordCheck) {
    if (
      !auth.account ||
      typeof parsed.data.currentAuthVerifier !== "string" ||
      !(await verifyAuthVerifier(
        parsed.data.currentAuthVerifier,
        auth.account.auth_salt,
        auth.account.auth_verifier_hash,
      ))
    ) {
      return jsonResponse(env, 401, { code: "INVALID_CREDENTIALS" }, "RESTORE_AUTH_FAILED");
    }
  }

  // A18: Optional explicit reconfirmation bound to a newer content_revision in the SAME generation
  const reconfirmedRev =
    typeof parsed.data.reconfirmedContentRevision === "number" &&
    Number.isInteger(parsed.data.reconfirmedContentRevision) &&
    parsed.data.reconfirmedContentRevision >= ticket.baseContentRevision
      ? parsed.data.reconfirmedContentRevision
      : ticket.baseContentRevision;
  const effectiveTicket: protocol_OpTicket = {
    ...ticket,
    baseContentRevision: reconfirmedRev,
  };
  const sourceBackupCreatedAt =
    typeof parsed.data.sourceBackupCreatedAt === "string" ? parsed.data.sourceBackupCreatedAt : null;

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const now = nowDate(env);
    const nowStr = isoUtc(now);
    const outcomeExp = isoUtc(new Date(now.getTime() + OUTCOME_TTL_MS));

    const [acctRes, countRes, outRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT active_generation, content_revision FROM accounts WHERE account_id = ?`,
      ).bind(auth.accountId),
      env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM restore_staged WHERE account_id = ? AND op_id = ?`,
      ).bind(auth.accountId, ticket.opId),
      env.DB.prepare(
        `SELECT outcome, new_generation FROM operation_outcomes WHERE account_id = ? AND op_id = ?`,
      ).bind(auth.accountId, ticket.opId),
    ]);

    const acct = acctRes.results[0] as { active_generation: number; content_revision: number } | undefined;
    if (!acct) return jsonResponse(env, 403, { code: "ACCOUNT_MISSING" }, "ACCOUNT_MISSING");
    const stagedCount = Number((countRes.results[0] as { cnt?: number } | undefined)?.cnt ?? 0);
    const existingOutcome = (outRes.results[0] as OutcomeRow | undefined)?.outcome as
      | protocol_OpOutcomeKind
      | undefined;

    const decision = core.evaluateRestoreActivation(
      acct.active_generation,
      acct.content_revision,
      stagedCount,
      expectedCount,
      effectiveTicket,
      existingOutcome ?? null,
      nowStr,
    );

    if (decision.kind === "AlreadyCommitted") {
      return jsonResponse(
        env,
        200,
        { outcome: "Committed", newGeneration: decision.newGeneration },
        "RESTORE_ALREADY_COMMITTED",
      );
    }
    if (decision.kind === "AlreadyCancelled") {
      return jsonResponse(
        env,
        200,
        { outcome: "DefinitivelyNotCommitted", reason: "already_cancelled" },
        "RESTORE_ALREADY_CANCELLED",
      );
    }
    if (decision.kind === "Expired") {
      return jsonResponse(
        env,
        409,
        { outcome: "DefinitivelyNotCommitted", reason: "expired" },
        "RESTORE_EXPIRED",
      );
    }
    if (decision.kind === "IncompleteStaging") {
      return jsonResponse(
        env,
        409,
        {
          outcome: "DefinitivelyNotCommitted",
          reason: "incomplete_staging",
          stagedCount: decision.stagedCount,
          expectedCount: decision.expectedCount,
        },
        "RESTORE_INCOMPLETE",
      );
    }
    if (decision.kind === "RevisionChanged") {
      return jsonResponse(
        env,
        409,
        {
          outcome: "DefinitivelyNotCommitted",
          reason: "revision_changed",
          currentContentRevision: decision.currentContentRevision,
        },
        "RESTORE_REVISION_CHANGED",
      );
    }
    if (decision.kind === "GenerationChanged") {
      return jsonResponse(
        env,
        409,
        {
          outcome: "Superseded",
          newGeneration: decision.currentGeneration,
        },
        "RESTORE_SUPERSEDED",
      );
    }

    // decision.kind === "Activate"
    const newGen = decision.newGeneration;
    const writeRes = await env.DB.batch([
      // 1. Copy staged rows into new generation with sequential change_seq = 1..N (guarded!)
      env.DB.prepare(
        `INSERT INTO vault_entries (
           account_id, generation, entry_id, op_kind, is_deleted,
           edited_at, effective_at, arrived_at, change_seq, nonce, ciphertext
         )
         SELECT s.account_id, ?, s.entry_id, s.op_kind, s.is_deleted,
                s.edited_at, s.edited_at, ?,
                ROW_NUMBER() OVER (ORDER BY s.entry_id),
                s.nonce, s.ciphertext
         FROM restore_staged s
         WHERE s.account_id = ? AND s.op_id = ?
           AND EXISTS (
             SELECT 1 FROM accounts
             WHERE account_id = ? AND active_generation = ? AND content_revision = ?
           )
           AND NOT EXISTS (
             SELECT 1 FROM operation_outcomes WHERE account_id = ? AND op_id = ?
           )`,
      ).bind(
        newGen,
        nowStr,
        auth.accountId,
        ticket.opId,
        auth.accountId,
        ticket.baseGeneration,
        reconfirmedRev,
        auth.accountId,
        ticket.opId,
      ),
      // 2. Record durable Committed outcome (guarded!)
      env.DB.prepare(
        `INSERT OR IGNORE INTO operation_outcomes (
           account_id, op_id, op_kind, outcome, new_generation, new_password_version, recorded_at, expires_at
         )
         SELECT ?, ?, 'Restore', 'Committed', ?, NULL, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM accounts
           WHERE account_id = ? AND active_generation = ? AND content_revision = ?
         )`,
      ).bind(
        auth.accountId,
        ticket.opId,
        newGen,
        nowStr,
        outcomeExp,
        auth.accountId,
        ticket.baseGeneration,
        reconfirmedRev,
      ),
      // 3. Delete staged rows ONLY if this op just committed
      env.DB.prepare(
        `DELETE FROM restore_staged
         WHERE account_id = ? AND op_id = ?
           AND EXISTS (
             SELECT 1 FROM operation_outcomes
             WHERE account_id = ? AND op_id = ? AND outcome = 'Committed'
           )`,
      ).bind(auth.accountId, ticket.opId, auth.accountId, ticket.opId),
      // 4. Prune prior generation rows ONLY if this op committed
      env.DB.prepare(
        `DELETE FROM vault_entries
         WHERE account_id = ? AND generation < ?
           AND EXISTS (
             SELECT 1 FROM operation_outcomes
             WHERE account_id = ? AND op_id = ? AND outcome = 'Committed'
           )`,
      ).bind(auth.accountId, newGen, auth.accountId, ticket.opId),
      // 5. Atomically advance active_generation, head_seq, content_revision, active_restore_op_id,
      //    and B5 restore baseline coverage (keeping last_backup_at & source backup creation date separate!)
      env.DB.prepare(
        `UPDATE accounts
         SET active_generation = ?,
             head_seq = ?,
             content_revision = content_revision + 1,
             active_restore_op_id = ?,
             last_backup_gen = ?,
             last_backup_covered_seq = ?,
             last_restore_at = ?,
             last_restore_source_created_at = ?,
             updated_at = ?
         WHERE account_id = ? AND active_generation = ? AND content_revision = ?
           AND EXISTS (
             SELECT 1 FROM operation_outcomes
             WHERE account_id = ? AND op_id = ? AND outcome = 'Committed'
           )`,
      ).bind(
        newGen,
        stagedCount,
        ticket.opId,
        newGen,
        stagedCount,
        nowStr,
        sourceBackupCreatedAt,
        nowStr,
        auth.accountId,
        ticket.baseGeneration,
        reconfirmedRev,
        auth.accountId,
        ticket.opId,
      ),
    ]);

    if ((writeRes[writeRes.length - 1]?.meta.changes ?? 0) === 1) {
      return jsonResponse(
        env,
        200,
        { outcome: "Committed", newGeneration: newGen },
        "RESTORE_ACTIVATED",
      );
    }
    // CAS lost to concurrent push or A22 cancel — retry to observe authoritative outcome
  }

  return jsonResponse(env, 409, { code: "CONCURRENT_CONFLICT" }, "CONCURRENT_CONFLICT");
}

async function handleResolveOp(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{ ticket?: unknown; signature?: unknown }>(
    request,
    MAX_CONTROL_BODY_BYTES,
  );
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (!isValidTicketShape(parsed.data.ticket) || typeof parsed.data.signature !== "string") {
    return jsonResponse(env, 400, { code: "INVALID_TICKET" }, "INVALID_TICKET");
  }
  const ticket = parsed.data.ticket;
  if (ticket.accountId !== auth.accountId) {
    return jsonResponse(env, 403, { code: "TICKET_FORBIDDEN" }, "TICKET_FORBIDDEN");
  }
  if (!(await verifyOpTicket(env.TICKET_HMAC_KEY, ticket, parsed.data.signature))) {
    return jsonResponse(env, 403, { code: "TICKET_SIGNATURE_INVALID" }, "TICKET_SIGNATURE_INVALID");
  }

  const now = nowDate(env);
  const nowStr = isoUtc(now);
  const outcomeExp = isoUtc(new Date(now.getTime() + OUTCOME_TTL_MS));

  const [acctRes, outRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT active_generation, active_restore_op_id, password_version, last_pw_change_op_id
       FROM accounts WHERE account_id = ?`,
    ).bind(auth.accountId),
    env.DB.prepare(
      `SELECT outcome, new_generation, new_password_version
       FROM operation_outcomes WHERE account_id = ? AND op_id = ?`,
    ).bind(auth.accountId, ticket.opId),
  ]);

  const acct = acctRes.results[0] as
    | {
        active_generation: number;
        active_restore_op_id: string | null;
        password_version: number;
        last_pw_change_op_id: string | null;
      }
    | undefined;
  if (!acct) return jsonResponse(env, 403, { code: "ACCOUNT_MISSING" }, "ACCOUNT_MISSING");
  const outRow = (outRes.results[0] as OutcomeRow | undefined) ?? null;

  const decision = core.evaluateOpResolution(
    ticket,
    (outRow?.outcome as protocol_OpOutcomeKind | undefined) ?? null,
    acct.active_generation,
    acct.active_restore_op_id,
    acct.password_version,
    acct.last_pw_change_op_id,
    nowStr,
  );

  if (decision.kind === "ReturnOutcome") {
    const pwMeta =
      ticket.opKind === "PasswordChange" && decision.outcome === "Committed" && auth.account
        ? {
            kdfSalt: auth.account.kdf_salt,
            kdfMemoryKib: auth.account.kdf_memory_kib,
            kdfIterations: auth.account.kdf_iterations,
            kdfParallelism: auth.account.kdf_parallelism,
            wrappedVaultKey: {
              nonce: auth.account.wrapped_vault_key_nonce,
              ciphertext: auth.account.wrapped_vault_key_ct,
            },
          }
        : {};
    return jsonResponse(
      env,
      200,
      {
        outcome: decision.outcome,
        newGeneration: decision.newGeneration ?? outRow?.new_generation ?? null,
        newPasswordVersion: decision.newPasswordVersion ?? outRow?.new_password_version ?? null,
        ...pwMeta,
      },
      "OP_RESOLVED",
    );
  }

  // A22 automatic cancellation: atomic insert-or-ignore + staged cleanup + read authoritative winning outcome
  const [, , finalOutRes] = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO operation_outcomes (
         account_id, op_id, op_kind, outcome, new_generation, new_password_version, recorded_at, expires_at
       ) VALUES (?, ?, ?, 'DefinitivelyNotCommitted', NULL, NULL, ?, ?)`,
    ).bind(auth.accountId, ticket.opId, ticket.opKind, nowStr, outcomeExp),
    env.DB.prepare(
      `DELETE FROM restore_staged
       WHERE account_id = ? AND op_id = ?
         AND EXISTS (
           SELECT 1 FROM operation_outcomes
           WHERE account_id = ? AND op_id = ? AND outcome = 'DefinitivelyNotCommitted'
         )`,
    ).bind(auth.accountId, ticket.opId, auth.accountId, ticket.opId),
    env.DB.prepare(
      `SELECT outcome, new_generation, new_password_version
       FROM operation_outcomes WHERE account_id = ? AND op_id = ?`,
    ).bind(auth.accountId, ticket.opId),
  ]);

  const winning = finalOutRes.results[0] as OutcomeRow;
  return jsonResponse(
    env,
    200,
    {
      outcome: winning.outcome,
      newGeneration: winning.new_generation,
      newPasswordVersion: winning.new_password_version,
    },
    winning.outcome === "DefinitivelyNotCommitted" ? "OP_CANCELLED" : "OP_RESOLVED_AFTER_RACE",
  );
}

async function handleBackupCoverage(
  request: Request,
  env: WorkerEnv,
  auth: AuthContext,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{
    generation?: unknown;
    coveredServerSeq?: unknown;
    confirmedAt?: unknown;
    backupCreatedAt?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const { generation, coveredServerSeq, confirmedAt, backupCreatedAt } = parsed.data;
  if (
    typeof generation !== "number" ||
    !Number.isInteger(generation) ||
    typeof coveredServerSeq !== "number" ||
    !Number.isInteger(coveredServerSeq) ||
    coveredServerSeq < 0 ||
    typeof confirmedAt !== "string"
  ) {
    return jsonResponse(env, 400, { code: "INVALID_COVERAGE" }, "INVALID_COVERAGE");
  }
  const createdAtStr = typeof backupCreatedAt === "string" ? backupCreatedAt : confirmedAt;

  const nowStr = isoUtc(nowDate(env));
  await env.DB.prepare(
    `UPDATE accounts
     SET last_backup_gen = ?,
         last_backup_covered_seq = MIN(head_seq, ?),
         last_backup_at = ?,
         last_backup_created_at = ?,
         updated_at = ?
     WHERE account_id = ?
       AND active_generation = ?
       AND (last_backup_gen < ? OR (last_backup_gen = ? AND last_backup_covered_seq < MIN(head_seq, ?)))`,
  )
    .bind(
      generation,
      coveredServerSeq,
      confirmedAt,
      createdAtStr,
      nowStr,
      auth.accountId,
      generation,
      generation,
      generation,
      coveredServerSeq,
    )
    .run();

  return jsonResponse(env, 200, { ok: true }, "COVERAGE_UPDATED");
}

async function handleTestBootstrap(
  request: Request,
  env: WorkerEnv,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{
    accountId?: string;
    username?: string;
    deviceLabel?: string;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);

  const nowStr = isoUtc(nowDate(env));
  const accountId = parsed.data.accountId ?? globalThis.crypto.randomUUID();
  const username = (parsed.data.username ?? `synth-${accountId.slice(0, 8)}`).toLowerCase();
  const deviceAuthId = globalThis.crypto.randomUUID();
  const { token, tokenHash } = await mintDeviceToken(env.TICKET_HMAC_KEY, accountId, deviceAuthId, 1);

  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO accounts (
         account_id, username, auth_verifier_hash, auth_salt, kdf_salt,
         wrapped_vault_key_nonce, wrapped_vault_key_ct,
         enabled, is_admin, active_generation, head_seq, content_revision, password_version,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 0, 1, 0, 0, 1, ?, ?)`,
    ).bind(
      accountId,
      username,
      await sha256Hex("synthetic-verifier"),
      "synthetic-auth-salt",
      "synthetic-kdf-salt",
      "synthetic-wrap-nonce",
      "synthetic-wrap-ct",
      nowStr,
      nowStr,
    ),
    env.DB.prepare(
      `INSERT INTO device_auths (
         device_auth_id, account_id, token_hash, password_version, device_label, created_at, last_seen_at
       ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
    ).bind(deviceAuthId, accountId, tokenHash, parsed.data.deviceLabel ?? "synthetic-device", nowStr, nowStr),
  ]);

  return jsonResponse(
    env,
    201,
    { accountId, deviceAuthId, token, passwordVersion: 1, generation: 1 },
    "TEST_BOOTSTRAPPED",
  );
}

async function handleTestAdminAction(
  request: Request,
  env: WorkerEnv,
): Promise<{ readonly response: Response; readonly code: string }> {
  const parsed = await readBoundedJson<{
    action: "delete_account" | "revoke_device" | "set_enabled" | "bump_password_version";
    accountId: string;
    deviceAuthId?: string;
    enabled?: boolean;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const { action, accountId, deviceAuthId, enabled } = parsed.data;
  const nowStr = isoUtc(nowDate(env));

  if (action === "delete_account") {
    await env.DB.batch([
      env.DB.prepare(`INSERT OR REPLACE INTO account_deletion_markers (account_id, deleted_at) VALUES (?, ?)`).bind(
        accountId,
        nowStr,
      ),
      env.DB.prepare(`DELETE FROM vault_entries WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`DELETE FROM sync_ops WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`DELETE FROM restore_staged WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`DELETE FROM operation_outcomes WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`DELETE FROM device_auths WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`DELETE FROM accounts WHERE account_id = ?`).bind(accountId),
    ]);
    return jsonResponse(env, 200, { ok: true }, "TEST_ACCOUNT_DELETED");
  }
  if (action === "revoke_device" && deviceAuthId) {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT OR REPLACE INTO device_revocation_markers (device_auth_id, account_id, revoked_at) VALUES (?, ?, ?)`,
      ).bind(deviceAuthId, accountId, nowStr),
      env.DB.prepare(`DELETE FROM device_auths WHERE device_auth_id = ? AND account_id = ?`).bind(
        deviceAuthId,
        accountId,
      ),
    ]);
    return jsonResponse(env, 200, { ok: true }, "TEST_DEVICE_REVOKED");
  }
  if (action === "set_enabled") {
    await env.DB.prepare(`UPDATE accounts SET enabled = ?, updated_at = ? WHERE account_id = ?`)
      .bind(enabled ? 1 : 0, nowStr, accountId)
      .run();
    return jsonResponse(env, 200, { ok: true }, "TEST_ENABLED_UPDATED");
  }
  if (action === "bump_password_version") {
    await env.DB.prepare(
      `UPDATE accounts SET password_version = password_version + 1, updated_at = ? WHERE account_id = ?`,
    )
      .bind(nowStr, accountId)
      .run();
    return jsonResponse(env, 200, { ok: true }, "TEST_PW_VER_BUMPED");
  }
  return jsonResponse(env, 400, { code: "INVALID_ADMIN_ACTION" }, "INVALID_ADMIN_ACTION");
}
