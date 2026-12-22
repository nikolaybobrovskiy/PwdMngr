import type { WorkerCore } from "../../generated/ak0/WorkerCore/WorkerCore.ts";
import { generateOpaqueToken, sha256Hex, verifyAuthVerifier } from "./crypto_hmac.ts";
import {
  MAX_CONTROL_BODY_BYTES,
  isoUtc,
  isValidUuid,
  jsonResponse,
  nowDate,
  readBoundedJson,
  type AccountRow,
  type AuthContext,
  type RouteResult,
} from "./http.ts";
import type { WorkerEnv } from "./types.ts";

const MEMBER_INVITE_TTL_MS = 24 * 60 * 60 * 1000; // A36: exactly 24 hours

/** POST /api/admin/invites — A35/A36 issue single-use ordinary member invite (no password re-entry). */
export async function handleAdminIssueInvite(
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const acct = auth.account!;
  const decision = core.evaluateMemberInviteIssue(
    true,
    acct.enabled === 1,
    acct.is_admin === 1,
  );
  if (decision.kind === "Reject") {
    return jsonResponse(env, 403, { code: decision.code }, decision.code.toUpperCase());
  }

  const now = nowDate(env);
  const nowStr = isoUtc(now);
  const expiresAt = isoUtc(new Date(now.getTime() + MEMBER_INVITE_TTL_MS));
  const inviteId = globalThis.crypto.randomUUID();
  const rawToken = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(rawToken);

  // Guard insert on actor still being an active admin at commit
  const res = await env.DB.prepare(
    `INSERT INTO invitations (
       invite_id, token_hash, role, created_by_account_id, created_at, expires_at
     )
     SELECT ?, ?, 'member', ?, ?, ?
     WHERE EXISTS (
       SELECT 1 FROM accounts WHERE account_id = ? AND is_admin = 1 AND enabled = 1
     )`,
  )
    .bind(inviteId, tokenHash, auth.accountId, nowStr, expiresAt, auth.accountId)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return jsonResponse(env, 403, { code: "admin_required" }, "ADMIN_REQUIRED");
  }

  return jsonResponse(
    env,
    201,
    { inviteId, token: rawToken, role: "Member", expiresAt },
    "MEMBER_INVITE_ISSUED",
  );
}

/** GET /api/admin/invites — List member invitations issued by this admin (never returns raw tokens). */
export async function handleAdminListInvites(
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const acct = auth.account!;
  const decision = core.evaluateMemberInviteIssue(true, acct.enabled === 1, acct.is_admin === 1);
  if (decision.kind === "Reject") {
    return jsonResponse(env, 403, { code: decision.code }, decision.code.toUpperCase());
  }
  const serverNow = isoUtc(nowDate(env));
  const rows = await env.DB.prepare(
    `SELECT invite_id, role, created_at, expires_at, redeemed_at, cancelled_at
     FROM invitations
     WHERE created_by_account_id = ? AND role = 'member'
     ORDER BY CASE WHEN redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at >= ? THEN 0 ELSE 1 END,
              created_at DESC`,
  )
    .bind(auth.accountId, serverNow)
    .all<{
      invite_id: string;
      role: string;
      created_at: string;
      expires_at: string;
      redeemed_at: string | null;
      cancelled_at: string | null;
    }>();

  return jsonResponse(
    env,
    200,
    {
      serverNow,
      invites: rows.results.map((r) => ({
        inviteId: r.invite_id,
        role: "Member",
        createdAt: r.created_at,
        expiresAt: r.expires_at,
        redeemedAt: r.redeemed_at,
        cancelledAt: r.cancelled_at,
      })),
    },
    "ADMIN_INVITES_OK",
  );
}

/** POST /api/admin/invites/cancel — A36 manually cancel an unused member invitation. */
export async function handleAdminCancelInvite(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const acct = auth.account!;
  const decision = core.evaluateMemberInviteIssue(true, acct.enabled === 1, acct.is_admin === 1);
  if (decision.kind === "Reject") {
    return jsonResponse(env, 403, { code: decision.code }, decision.code.toUpperCase());
  }
  const parsed = await readBoundedJson<{ inviteId?: unknown }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (!isValidUuid(parsed.data.inviteId)) {
    return jsonResponse(env, 400, { code: "INVALID_INVITE_ID" }, "INVALID_INVITE_ID");
  }

  const nowStr = isoUtc(nowDate(env));
  const res = await env.DB.prepare(
    `UPDATE invitations
     SET cancelled_at = ?
     WHERE invite_id = ? AND role = 'member' AND created_by_account_id = ?
       AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at >= ?
       AND EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND is_admin = 1 AND enabled = 1)`,
  )
    .bind(nowStr, parsed.data.inviteId.toLowerCase(), auth.accountId, nowStr, auth.accountId)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return jsonResponse(env, 404, { code: "INVITE_NOT_CANCELLABLE" }, "INVITE_NOT_CANCELLABLE");
  }
  return jsonResponse(env, 200, { ok: true }, "MEMBER_INVITE_CANCELLED");
}

/** GET /api/admin/members — List family accounts (metadata only, zero vault data). */
export async function handleAdminListMembers(
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const acct = auth.account!;
  const decision = core.evaluateMemberInviteIssue(true, acct.enabled === 1, acct.is_admin === 1);
  if (decision.kind === "Reject") {
    return jsonResponse(env, 403, { code: decision.code }, decision.code.toUpperCase());
  }
  const rows = await env.DB.prepare(
    `SELECT account_id, username, is_admin, enabled, created_at
     FROM accounts ORDER BY created_at ASC`,
  ).all<{
    account_id: string;
    username: string;
    is_admin: number;
    enabled: number;
    created_at: string;
  }>();

  return jsonResponse(
    env,
    200,
    {
      members: rows.results.map((r) => ({
        accountId: r.account_id,
        username: r.username,
        isAdmin: r.is_admin === 1,
        enabled: r.enabled === 1,
        createdAt: r.created_at,
      })),
    },
    "ADMIN_MEMBERS_OK",
  );
}

/** POST /api/admin/members/disable — B8/A29/A32 enable or temporarily disable an ordinary member. */
export async function handleAdminDisableMember(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{ targetAccountId?: unknown; enabled?: unknown }>(
    request,
    MAX_CONTROL_BODY_BYTES,
  );
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const { targetAccountId, enabled } = parsed.data;
  if (!isValidUuid(targetAccountId) || typeof enabled !== "boolean") {
    return jsonResponse(env, 400, { code: "INVALID_DISABLE_BODY" }, "INVALID_DISABLE_BODY");
  }

  const targetId = targetAccountId.toLowerCase();
  const [actorRes, targetRes, countRes] = await env.DB.batch([
    env.DB.prepare(`SELECT is_admin, enabled FROM accounts WHERE account_id = ?`).bind(auth.accountId),
    env.DB.prepare(`SELECT account_id, is_admin, enabled FROM accounts WHERE account_id = ?`).bind(
      targetId,
    ),
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM accounts WHERE is_admin = 1 AND enabled = 1`),
  ]);

  const actor = actorRes.results[0] as { is_admin: number; enabled: number } | undefined;
  const target = targetRes.results[0] as { account_id: string; is_admin: number; enabled: number } | undefined;
  const activeAdmins = Number((countRes.results[0] as { cnt?: number } | undefined)?.cnt ?? 0);

  const decision = core.evaluateAdminDisableMember(
    actor?.is_admin === 1,
    actor?.enabled === 1,
    target !== undefined,
    target?.is_admin === 1,
    enabled,
    activeAdmins,
  );
  if (decision.kind === "Reject") {
    const status =
      decision.code === "target_not_found"
        ? 404
        : decision.code === "admin_required"
          ? 403
          : 409;
    return jsonResponse(env, status, { code: decision.code }, decision.code.toUpperCase());
  }

  const nowStr = isoUtc(nowDate(env));
  const res = await env.DB.prepare(
    `UPDATE accounts
     SET enabled = ?, updated_at = ?
     WHERE account_id = ? AND is_admin = 0
       AND EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND is_admin = 1 AND enabled = 1)`,
  )
    .bind(enabled ? 1 : 0, nowStr, targetId, auth.accountId)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return jsonResponse(env, 409, { code: "CONCURRENT_ROLE_CHANGE" }, "CONCURRENT_ROLE_CHANGE");
  }
  return jsonResponse(
    env,
    200,
    { ok: true, targetAccountId: targetId, enabled },
    enabled ? "MEMBER_ENABLED" : "MEMBER_DISABLED",
  );
}

/** POST /api/admin/members/delete — A20/A28/A29/A32 permanent member account deletion. */
export async function handleAdminDeleteMember(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{
    targetAccountId?: unknown;
    targetUsername?: unknown;
    adminAuthVerifier?: unknown;
    confirmIrreversible?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const { targetAccountId, targetUsername, adminAuthVerifier, confirmIrreversible } = parsed.data;
  if (
    !isValidUuid(targetAccountId) ||
    typeof targetUsername !== "string" ||
    typeof adminAuthVerifier !== "string" ||
    typeof confirmIrreversible !== "boolean"
  ) {
    return jsonResponse(env, 400, { code: "INVALID_DELETE_BODY" }, "INVALID_DELETE_BODY");
  }

  const normTyped = core.normalizeAccountUsername(targetUsername);
  const typedCanonical = normTyped.ok ? normTyped.value : "";
  const targetId = targetAccountId.toLowerCase();

  const [actorRes, targetRes, countRes] = await env.DB.batch([
    env.DB.prepare(
      `SELECT account_id, is_admin, enabled, auth_verifier_hash, auth_salt
       FROM accounts WHERE account_id = ?`,
    ).bind(auth.accountId),
    env.DB.prepare(
      `SELECT account_id, username, is_admin, enabled FROM accounts WHERE account_id = ?`,
    ).bind(targetId),
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM accounts WHERE is_admin = 1 AND enabled = 1`),
  ]);

  const actor = actorRes.results[0] as AccountRow | undefined;
  const target = targetRes.results[0] as
    | { account_id: string; username: string; is_admin: number; enabled: number }
    | undefined;
  const activeAdmins = Number((countRes.results[0] as { cnt?: number } | undefined)?.cnt ?? 0);

  const adminPasswordVerified = actor
    ? await verifyAuthVerifier(adminAuthVerifier, actor.auth_salt, actor.auth_verifier_hash)
    : false;

  const decision = core.evaluateAdminDeleteMember(
    actor?.is_admin === 1,
    actor?.enabled === 1,
    adminPasswordVerified,
    confirmIrreversible,
    target !== undefined,
    target?.is_admin === 1,
    target?.username ?? "",
    typedCanonical,
    activeAdmins,
  );
  if (decision.kind === "Reject") {
    const status =
      decision.code === "target_not_found"
        ? 404
        : decision.code === "admin_required" || decision.code === "invalid_admin_password"
          ? 403
          : 409;
    return jsonResponse(env, status, { code: decision.code }, decision.code.toUpperCase());
  }

  const nowStr = isoUtc(nowDate(env));
  // Atomic A20 + A28 recheck at commit:
  // Only writes account_deletion_markers if actor is STILL active admin and target is STILL non-admin
  // with exact matching username; all deletes are guarded by the marker's existence!
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO account_deletion_markers (account_id, deleted_at)
       SELECT ?, ?
       WHERE EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND is_admin = 1 AND enabled = 1)
         AND EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND username = ? AND is_admin = 0)`,
    ).bind(targetId, nowStr, auth.accountId, targetId, typedCanonical),
    env.DB.prepare(
      `DELETE FROM vault_entries WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `DELETE FROM sync_ops WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `DELETE FROM restore_staged WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `DELETE FROM operation_outcomes WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `DELETE FROM device_revocation_markers WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `DELETE FROM device_auths WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
    env.DB.prepare(
      `UPDATE invitations SET cancelled_at = ?
       WHERE created_by_account_id = ? AND redeemed_at IS NULL AND cancelled_at IS NULL
         AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(nowStr, targetId, targetId),
    env.DB.prepare(
      `DELETE FROM accounts WHERE account_id = ?
       AND EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
    ).bind(targetId, targetId),
  ]);

  if ((batchRes[0]?.meta.changes ?? 0) !== 1) {
    return jsonResponse(env, 409, { code: "CONCURRENT_ROLE_OR_STATE_CHANGE" }, "CONCURRENT_ROLE_OR_STATE_CHANGE");
  }
  return jsonResponse(env, 200, { ok: true, deletedAccountId: targetId }, "MEMBER_DELETED");
}
