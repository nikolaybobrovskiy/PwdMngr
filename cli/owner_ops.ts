import type { WorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { generateOpaqueToken, sha256Hex } from "../worker/src/crypto_hmac.ts";
import { isoUtc, isValidUuid } from "../worker/src/http.ts";
import type { D1DatabaseLike } from "../worker/src/types.ts";

/**
 * Owner-only maintenance operations (A29, A30, A31, A32, A33, A37).
 * Runs exclusively outside the PWA with direct authorized D1 access;
 * never exposed on public Worker HTTP routes.
 */

const ADMIN_INVITE_TTL_MS = 15 * 60 * 1000; // A37: exactly 15 minutes

export interface IssuedAdminInvite {
  readonly inviteId: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly replacedPriorCount: number;
}

export async function issueAdminInvite(
  db: D1DatabaseLike,
  now: Date = new Date(),
): Promise<IssuedAdminInvite> {
  const nowStr = isoUtc(now);
  const expiresAt = isoUtc(new Date(now.getTime() + ADMIN_INVITE_TTL_MS));
  const inviteId = globalThis.crypto.randomUUID();
  const rawToken = generateOpaqueToken(32);
  const tokenHash = await sha256Hex(rawToken);

  // A37: At most one outstanding admin invite across setup and recovery;
  // issuing a replacement atomically invalidates any prior unused admin link.
  const [cancelRes] = await db.batch([
    db.prepare(
      `UPDATE invitations
       SET cancelled_at = ?
       WHERE role = 'admin' AND redeemed_at IS NULL AND cancelled_at IS NULL`,
    ).bind(nowStr),
    db.prepare(
      `INSERT INTO invitations (
         invite_id, token_hash, role, created_by_account_id, created_at, expires_at
       ) VALUES (?, ?, 'admin', NULL, ?, ?)`,
    ).bind(inviteId, tokenHash, nowStr, expiresAt),
  ]);

  return {
    inviteId,
    token: rawToken,
    expiresAt,
    replacedPriorCount: cancelRes.meta.changes ?? 0,
  };
}

export async function cancelAdminInvite(
  db: D1DatabaseLike,
  now: Date = new Date(),
): Promise<{ readonly cancelledCount: number }> {
  const nowStr = isoUtc(now);
  const res = await db
    .prepare(
      `UPDATE invitations
       SET cancelled_at = ?
       WHERE role = 'admin' AND redeemed_at IS NULL AND cancelled_at IS NULL`,
    )
    .bind(nowStr)
    .run();
  return { cancelledCount: res.meta.changes ?? 0 };
}

export async function promoteMember(
  db: D1DatabaseLike,
  core: WorkerCore,
  targetAccountId: string,
  now: Date = new Date(),
): Promise<{ readonly ok: true; readonly accountId: string } | { readonly ok: false; readonly code: string }> {
  if (!isValidUuid(targetAccountId)) return { ok: false, code: "invalid_account_id" };
  const id = targetAccountId.toLowerCase();

  const row = await db
    .prepare(`SELECT account_id, enabled, is_admin FROM accounts WHERE account_id = ?`)
    .bind(id)
    .first<{ account_id: string; enabled: number; is_admin: number }>();

  const decision = core.evaluateOwnerPromote(
    row !== null,
    row !== null && row.enabled === 1,
    row !== null && row.is_admin === 1,
  );
  if (decision.kind === "Reject") {
    return { ok: false, code: decision.code };
  }

  const nowStr = isoUtc(now);
  const res = await db
    .prepare(
      `UPDATE accounts SET is_admin = 1, updated_at = ?
       WHERE account_id = ? AND enabled = 1 AND is_admin = 0`,
    )
    .bind(nowStr, id)
    .run();
  if ((res.meta.changes ?? 0) !== 1) {
    return { ok: false, code: "concurrent_state_change" };
  }
  return { ok: true, accountId: id };
}

export async function demoteAdmin(
  db: D1DatabaseLike,
  core: WorkerCore,
  targetAccountId: string,
  now: Date = new Date(),
): Promise<
  | { readonly ok: true; readonly accountId: string; readonly cancelledMemberInvites: number }
  | { readonly ok: false; readonly code: string }
> {
  if (!isValidUuid(targetAccountId)) return { ok: false, code: "invalid_account_id" };
  const id = targetAccountId.toLowerCase();

  const [targetRes, countRes] = await db.batch([
    db.prepare(`SELECT account_id, enabled, is_admin FROM accounts WHERE account_id = ?`).bind(id),
    db.prepare(`SELECT COUNT(*) AS cnt FROM accounts WHERE is_admin = 1 AND enabled = 1`),
  ]);
  const target = targetRes.results[0] as
    | { account_id: string; enabled: number; is_admin: number }
    | undefined;
  const activeAdmins = Number((countRes.results[0] as { cnt?: number } | undefined)?.cnt ?? 0);

  const decision = core.evaluateOwnerDemote(
    target !== undefined,
    target?.is_admin === 1,
    target?.enabled === 1,
    activeAdmins,
  );
  if (decision.kind === "Reject") {
    return { ok: false, code: decision.code };
  }

  const nowStr = isoUtc(now);
  // A29 + A32 + A33: Atomically demote ONLY if at least one other enabled admin remains,
  // and in the exact same transaction permanently cancel all unused member invites issued by this account_id.
  const [demoteRes, cancelInvRes] = await db.batch([
    db.prepare(
      `UPDATE accounts
       SET is_admin = 0, updated_at = ?
       WHERE account_id = ? AND is_admin = 1
         AND (enabled = 0 OR (SELECT COUNT(*) FROM accounts WHERE is_admin = 1 AND enabled = 1) > 1)`,
    ).bind(nowStr, id),
    db.prepare(
      `UPDATE invitations
       SET cancelled_at = ?
       WHERE created_by_account_id = ?
         AND role = 'member'
         AND redeemed_at IS NULL
         AND cancelled_at IS NULL
         AND EXISTS (SELECT 1 FROM accounts WHERE account_id = ? AND is_admin = 0)`,
    ).bind(nowStr, id, id),
  ]);

  if ((demoteRes.meta.changes ?? 0) !== 1) {
    return { ok: false, code: "last_admin_protected" };
  }
  return {
    ok: true,
    accountId: id,
    cancelledMemberInvites: cancelInvRes.meta.changes ?? 0,
  };
}

export async function listAccounts(db: D1DatabaseLike): Promise<
  Array<{
    readonly accountId: string;
    readonly username: string;
    readonly isAdmin: boolean;
    readonly enabled: boolean;
    readonly createdAt: string;
  }>
> {
  const res = await db
    .prepare(
      `SELECT account_id, username, is_admin, enabled, created_at
       FROM accounts ORDER BY created_at ASC`,
    )
    .all<{
      account_id: string;
      username: string;
      is_admin: number;
      enabled: number;
      created_at: string;
    }>();
  return res.results.map((r) => ({
    accountId: r.account_id,
    username: r.username,
    isAdmin: r.is_admin === 1,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
  }));
}
