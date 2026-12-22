import type {
  WorkerCore,
  protocol_InviteRole,
  protocol_OpOutcomeKind,
} from "../../generated/ak0/WorkerCore/WorkerCore.ts";
import {
  generateRandomHex,
  hashAuthVerifier,
  mintDeviceToken,
  sha256Hex,
  verifyAuthVerifier,
  verifyOpTicket,
} from "./crypto_hmac.ts";
import {
  MAX_CAS_RETRIES,
  MAX_CONTROL_BODY_BYTES,
  OUTCOME_TTL_MS,
  isoUtc,
  isValidTicketShape,
  isValidUuid,
  jsonResponse,
  nowDate,
  readBoundedJson,
  type AccountRow,
  type AuthContext,
  type RouteResult,
} from "./http.ts";
import type { WorkerEnv } from "./types.ts";

interface InvitationRow {
  invite_id: string;
  role: string;
  expires_at: string;
  redeemed_at: string | null;
  cancelled_at: string | null;
}

interface DeviceRow {
  device_auth_id: string;
  account_id: string;
  device_label: string;
  created_at: string;
  last_seen_at: string;
}

function dbRoleToProtocol(role: string): protocol_InviteRole {
  return role === "admin" ? "Admin" : "Member";
}

/** POST /api/invites/preview — A34 non-consuming invitation status check. */
export async function handleInvitePreview(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{ token?: unknown }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (typeof parsed.data.token !== "string" || parsed.data.token.length < 16) {
    return jsonResponse(env, 400, { code: "INVALID_TOKEN" }, "INVALID_TOKEN");
  }
  const tokenHash = await sha256Hex(parsed.data.token);
  const inv = await env.DB.prepare(
    `SELECT invite_id, role, expires_at, redeemed_at, cancelled_at
     FROM invitations WHERE token_hash = ?`,
  )
    .bind(tokenHash)
    .first<InvitationRow>();

  const nowStr = isoUtc(nowDate(env));
  const res = core.evaluateInvitePreview(
    inv !== null,
    inv?.redeemed_at !== null && inv !== null,
    inv?.cancelled_at !== null && inv !== null,
    inv?.expires_at ?? nowStr,
    nowStr,
    dbRoleToProtocol(inv?.role ?? "member"),
  );
  return jsonResponse(
    env,
    200,
    {
      valid: res.valid,
      status: res.status,
      role: res.role ?? null,
      expiresAt: res.valid && inv ? inv.expires_at : null,
    },
    res.valid ? "INVITE_VALID" : "INVITE_INVALID",
  );
}

/** POST /api/auth/register — A34/A36/A37/A38 single-use invite redemption. */
export async function handleAuthRegister(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{
    token?: unknown;
    accountId?: unknown;
    username?: unknown;
    kdfSalt?: unknown;
    kdfMemoryKib?: unknown;
    kdfIterations?: unknown;
    kdfParallelism?: unknown;
    authVerifier?: unknown;
    wrappedVaultKey?: { nonce?: unknown; ciphertext?: unknown };
    deviceLabel?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);

  const d = parsed.data;
  if (
    typeof d.token !== "string" ||
    d.token.length < 16 ||
    !isValidUuid(d.accountId) ||
    typeof d.username !== "string" ||
    typeof d.kdfSalt !== "string" ||
    d.kdfSalt.length < 8 ||
    typeof d.authVerifier !== "string" ||
    d.authVerifier.length < 16 ||
    !d.wrappedVaultKey ||
    typeof d.wrappedVaultKey.nonce !== "string" ||
    typeof d.wrappedVaultKey.ciphertext !== "string"
  ) {
    return jsonResponse(env, 400, { code: "INVALID_REGISTER_BODY" }, "INVALID_REGISTER_BODY");
  }

  const normUser = core.normalizeAccountUsername(d.username);
  if (!normUser.ok) {
    return jsonResponse(env, 400, { code: normUser.error }, "INVALID_USERNAME");
  }
  const canonicalUsername = normUser.value;
  const accountId = d.accountId.toLowerCase();
  const kdfMemoryKib =
    typeof d.kdfMemoryKib === "number" && Number.isInteger(d.kdfMemoryKib) && d.kdfMemoryKib >= 256
      ? d.kdfMemoryKib
      : 65536;
  const kdfIterations =
    typeof d.kdfIterations === "number" && Number.isInteger(d.kdfIterations) && d.kdfIterations >= 1
      ? d.kdfIterations
      : 3;
  const kdfParallelism =
    typeof d.kdfParallelism === "number" && Number.isInteger(d.kdfParallelism) && d.kdfParallelism >= 1
      ? d.kdfParallelism
      : 1;
  const deviceLabel =
    typeof d.deviceLabel === "string" ? d.deviceLabel.slice(0, 80) : "device";

  const tokenHash = await sha256Hex(d.token);
  const authSalt = generateRandomHex(16);
  const authVerifierHash = await hashAuthVerifier(d.authVerifier, authSalt);
  const deviceAuthId = globalThis.crypto.randomUUID();
  const { token: bearerToken, tokenHash: deviceTokenHash } = await mintDeviceToken(
    env.TICKET_HMAC_KEY,
    accountId,
    deviceAuthId,
    1,
  );

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const nowStr = isoUtc(nowDate(env));
    const [invRes, userRes, idRes, delRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT invite_id, role, expires_at, redeemed_at, cancelled_at
         FROM invitations WHERE token_hash = ?`,
      ).bind(tokenHash),
      env.DB.prepare(`SELECT 1 AS hit FROM accounts WHERE username = ?`).bind(canonicalUsername),
      env.DB.prepare(`SELECT 1 AS hit FROM accounts WHERE account_id = ?`).bind(accountId),
      env.DB.prepare(`SELECT 1 AS hit FROM account_deletion_markers WHERE account_id = ?`).bind(
        accountId,
      ),
    ]);

    const inv = (invRes.results[0] as InvitationRow | undefined) ?? null;
    const decision = core.evaluateInviteRedemption(
      inv !== null,
      inv?.redeemed_at !== null && inv !== null,
      inv?.cancelled_at !== null && inv !== null,
      inv?.expires_at ?? nowStr,
      nowStr,
      userRes.results.length > 0,
      idRes.results.length > 0 || delRes.results.length > 0,
      dbRoleToProtocol(inv?.role ?? "member"),
    );

    if (decision.kind === "Reject") {
      const status =
        decision.code === "username_taken" ||
        decision.code === "invite_already_redeemed" ||
        decision.code === "invite_cancelled" ||
        decision.code === "invite_expired" ||
        decision.code === "account_id_unavailable"
          ? 409
          : 404;
      return jsonResponse(env, status, { code: decision.code }, decision.code.toUpperCase());
    }

    const isAdminInt = decision.isAdmin ? 1 : 0;
    const inviteId = inv!.invite_id;

    // Atomic guarded single-use redemption:
    // 1. Insert account ONLY if invite is still valid at commit and account_id/username free
    // 2. Insert initial device_auth ONLY if account row was created
    // 3. Consume invite ONLY if account row exists and invite is still unredeemed/uncancelled/unexpired
    const writeRes = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO accounts (
           account_id, username, auth_verifier_hash, auth_salt,
           kdf_salt, kdf_memory_kib, kdf_iterations, kdf_parallelism,
           wrapped_vault_key_nonce, wrapped_vault_key_ct,
           enabled, is_admin, active_generation, head_seq, content_revision, password_version,
           created_at, updated_at
         )
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, 0, 0, 1, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM invitations
           WHERE invite_id = ? AND redeemed_at IS NULL AND cancelled_at IS NULL AND expires_at >= ?
         )
         AND NOT EXISTS (SELECT 1 FROM account_deletion_markers WHERE account_id = ?)`,
      ).bind(
        accountId,
        canonicalUsername,
        authVerifierHash,
        authSalt,
        d.kdfSalt,
        kdfMemoryKib,
        kdfIterations,
        kdfParallelism,
        d.wrappedVaultKey.nonce,
        d.wrappedVaultKey.ciphertext,
        isAdminInt,
        nowStr,
        nowStr,
        inviteId,
        nowStr,
        accountId,
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO device_auths (
           device_auth_id, account_id, token_hash, password_version, device_label, created_at, last_seen_at
         )
         SELECT ?, ?, ?, 1, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM accounts WHERE account_id = ?)`,
      ).bind(deviceAuthId, accountId, deviceTokenHash, deviceLabel, nowStr, nowStr, accountId),
      env.DB.prepare(
        `UPDATE invitations
         SET redeemed_at = ?
         WHERE invite_id = ?
           AND redeemed_at IS NULL
           AND cancelled_at IS NULL
           AND expires_at >= ?
           AND EXISTS (SELECT 1 FROM accounts WHERE account_id = ?)`,
      ).bind(nowStr, inviteId, nowStr, accountId),
    ]);

    if ((writeRes[2]?.meta.changes ?? 0) === 1) {
      return jsonResponse(
        env,
        201,
        {
          accountId,
          username: canonicalUsername,
          isAdmin: decision.isAdmin,
          deviceAuthId,
          token: bearerToken,
          activeGeneration: 1,
          headSeq: 0,
          contentRevision: 0,
          passwordVersion: 1,
        },
        "REGISTER_OK",
      );
    }
    // Race on invite or username — loop once to return exact authoritative rejection reason
  }

  return jsonResponse(env, 409, { code: "CONCURRENT_CONFLICT" }, "CONCURRENT_CONFLICT");
}

/** POST /api/auth/kdf-params — Fetch KDF salt & params for online sign-in. */
export async function handleAuthKdfParams(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{ username?: unknown }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  if (typeof parsed.data.username !== "string") {
    return jsonResponse(env, 400, { code: "INVALID_USERNAME" }, "INVALID_USERNAME");
  }
  const norm = core.normalizeAccountUsername(parsed.data.username);
  if (!norm.ok) return jsonResponse(env, 400, { code: norm.error }, "INVALID_USERNAME");

  const acct = await env.DB.prepare(
    `SELECT account_id, kdf_salt, kdf_memory_kib, kdf_iterations, kdf_parallelism, password_version
     FROM accounts WHERE username = ?`,
  )
    .bind(norm.value)
    .first<{
      account_id: string;
      kdf_salt: string;
      kdf_memory_kib: number;
      kdf_iterations: number;
      kdf_parallelism: number;
      password_version: number;
    }>();

  if (!acct) {
    return jsonResponse(env, 404, { code: "ACCOUNT_NOT_FOUND" }, "ACCOUNT_NOT_FOUND");
  }
  return jsonResponse(
    env,
    200,
    {
      accountId: acct.account_id,
      kdfSalt: acct.kdf_salt,
      kdfMemoryKib: acct.kdf_memory_kib,
      kdfIterations: acct.kdf_iterations,
      kdfParallelism: acct.kdf_parallelism,
      passwordVersion: acct.password_version,
    },
    "KDF_PARAMS_OK",
  );
}

/** POST /api/auth/login — Online sign-in; always issues a fresh device_auth_id (A21). */
export async function handleAuthLogin(
  request: Request,
  env: WorkerEnv,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{
    accountId?: unknown;
    authVerifier?: unknown;
    deviceLabel?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const d = parsed.data;
  if (!isValidUuid(d.accountId) || typeof d.authVerifier !== "string") {
    return jsonResponse(env, 400, { code: "INVALID_LOGIN_BODY" }, "INVALID_LOGIN_BODY");
  }

  const acct = await env.DB.prepare(
    `SELECT account_id, username, auth_verifier_hash, auth_salt,
            kdf_salt, kdf_memory_kib, kdf_iterations, kdf_parallelism,
            wrapped_vault_key_nonce, wrapped_vault_key_ct,
            enabled, is_admin, active_generation, head_seq, content_revision, password_version
     FROM accounts WHERE account_id = ?`,
  )
    .bind(d.accountId.toLowerCase())
    .first<AccountRow>();

  if (!acct) {
    return jsonResponse(env, 401, { code: "INVALID_CREDENTIALS" }, "INVALID_CREDENTIALS");
  }
  const ok = await verifyAuthVerifier(d.authVerifier, acct.auth_salt, acct.auth_verifier_hash);
  if (!ok) {
    return jsonResponse(env, 401, { code: "INVALID_CREDENTIALS" }, "INVALID_CREDENTIALS");
  }
  if (acct.enabled !== 1) {
    return jsonResponse(env, 403, { code: "ACCOUNT_DISABLED" }, "ACCOUNT_DISABLED");
  }

  const nowStr = isoUtc(nowDate(env));
  const deviceAuthId = globalThis.crypto.randomUUID();
  const deviceLabel = typeof d.deviceLabel === "string" ? d.deviceLabel.slice(0, 80) : "device";
  const { token, tokenHash } = await mintDeviceToken(
    env.TICKET_HMAC_KEY,
    acct.account_id,
    deviceAuthId,
    acct.password_version,
  );

  await env.DB.prepare(
    `INSERT INTO device_auths (
       device_auth_id, account_id, token_hash, password_version, device_label, created_at, last_seen_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(deviceAuthId, acct.account_id, tokenHash, acct.password_version, deviceLabel, nowStr, nowStr)
    .run();

  return jsonResponse(
    env,
    200,
    {
      accountId: acct.account_id,
      username: acct.username,
      isAdmin: acct.is_admin === 1,
      deviceAuthId,
      token,
      activeGeneration: acct.active_generation,
      headSeq: acct.head_seq,
      contentRevision: acct.content_revision,
      passwordVersion: acct.password_version,
      wrappedVaultKey: {
        nonce: acct.wrapped_vault_key_nonce,
        ciphertext: acct.wrapped_vault_key_ct,
      },
      kdfSalt: acct.kdf_salt,
      kdfMemoryKib: acct.kdf_memory_kib,
      kdfIterations: acct.kdf_iterations,
      kdfParallelism: acct.kdf_parallelism,
    },
    "LOGIN_OK",
  );
}

/** POST /api/account/password-change — A13/A27/A38/A42/A43/§4 atomic key re-wrap & password version bump. */
export async function handlePasswordChange(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{
    ticket?: unknown;
    signature?: unknown;
    currentAuthVerifier?: unknown;
    newAuthVerifier?: unknown;
    newKdfSalt?: unknown;
    newKdfMemoryKib?: unknown;
    newKdfIterations?: unknown;
    newKdfParallelism?: unknown;
    newWrappedVaultKey?: { nonce?: unknown; ciphertext?: unknown };
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const d = parsed.data;
  if (
    !isValidTicketShape(d.ticket) ||
    typeof d.signature !== "string" ||
    typeof d.currentAuthVerifier !== "string" ||
    typeof d.newAuthVerifier !== "string" ||
    d.newAuthVerifier.length < 16 ||
    typeof d.newKdfSalt !== "string" ||
    d.newKdfSalt.length < 8 ||
    !d.newWrappedVaultKey ||
    typeof d.newWrappedVaultKey.nonce !== "string" ||
    typeof d.newWrappedVaultKey.ciphertext !== "string"
  ) {
    return jsonResponse(env, 400, { code: "INVALID_PASSWORD_CHANGE_BODY" }, "INVALID_PASSWORD_CHANGE_BODY");
  }

  const ticket = d.ticket;
  if (ticket.opKind !== "PasswordChange" || ticket.accountId !== auth.accountId) {
    return jsonResponse(env, 403, { code: "TICKET_FORBIDDEN" }, "TICKET_FORBIDDEN");
  }
  if (!(await verifyOpTicket(env.TICKET_HMAC_KEY, ticket, d.signature))) {
    return jsonResponse(env, 403, { code: "TICKET_SIGNATURE_INVALID" }, "TICKET_SIGNATURE_INVALID");
  }

  const newAuthSalt = generateRandomHex(16);
  const newAuthHash = await hashAuthVerifier(d.newAuthVerifier, newAuthSalt);
  const newKdfMemoryKib =
    typeof d.newKdfMemoryKib === "number" && Number.isInteger(d.newKdfMemoryKib) && d.newKdfMemoryKib >= 256
      ? d.newKdfMemoryKib
      : auth.account!.kdf_memory_kib;
  const newKdfIterations =
    typeof d.newKdfIterations === "number" && Number.isInteger(d.newKdfIterations) && d.newKdfIterations >= 1
      ? d.newKdfIterations
      : auth.account!.kdf_iterations;
  const newKdfParallelism =
    typeof d.newKdfParallelism === "number" && Number.isInteger(d.newKdfParallelism) && d.newKdfParallelism >= 1
      ? d.newKdfParallelism
      : auth.account!.kdf_parallelism;

  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
    const now = nowDate(env);
    const nowStr = isoUtc(now);
    const outcomeExp = isoUtc(new Date(now.getTime() + OUTCOME_TTL_MS));

    const [acctRes, outRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT account_id, enabled, auth_verifier_hash, auth_salt, password_version
         FROM accounts WHERE account_id = ?`,
      ).bind(auth.accountId),
      env.DB.prepare(
        `SELECT outcome, new_password_version FROM operation_outcomes
         WHERE account_id = ? AND op_id = ?`,
      ).bind(auth.accountId, ticket.opId),
    ]);

    const acct = acctRes.results[0] as
      | { account_id: string; enabled: number; auth_verifier_hash: string; auth_salt: string; password_version: number }
      | undefined;
    if (!acct) return jsonResponse(env, 403, { code: "ACCOUNT_MISSING" }, "ACCOUNT_MISSING");

    const recordedOutcome = (
      outRes.results[0] as { outcome?: protocol_OpOutcomeKind } | undefined
    )?.outcome;
    const currentVerified = await verifyAuthVerifier(
      d.currentAuthVerifier,
      acct.auth_salt,
      acct.auth_verifier_hash,
    );

    const decision = core.evaluatePasswordChange(
      acct.enabled === 1,
      currentVerified,
      acct.password_version,
      ticket,
      recordedOutcome ?? null,
      nowStr,
    );

    if (decision.kind === "AlreadyCommitted") {
      return jsonResponse(
        env,
        200,
        { outcome: "Committed", newPasswordVersion: decision.currentPasswordVersion },
        "PW_CHANGE_ALREADY_COMMITTED",
      );
    }
    if (decision.kind === "AlreadyCancelled") {
      return jsonResponse(
        env,
        200,
        { outcome: "DefinitivelyNotCommitted", reason: "already_cancelled" },
        "PW_CHANGE_ALREADY_CANCELLED",
      );
    }
    if (decision.kind === "Reject") {
      const status =
        decision.code === "invalid_current_password"
          ? 403
          : decision.code === "account_disabled"
            ? 403
            : 409;
      return jsonResponse(
        env,
        status,
        { outcome: "DefinitivelyNotCommitted", code: decision.code },
        decision.code.toUpperCase(),
      );
    }

    const newPwVer = decision.newPasswordVersion;
    const writeRes = await env.DB.batch([
      env.DB.prepare(
        `INSERT OR IGNORE INTO operation_outcomes (
           account_id, op_id, op_kind, outcome, new_generation, new_password_version, recorded_at, expires_at
         )
         SELECT ?, ?, 'PasswordChange', 'Committed', NULL, ?, ?, ?
         WHERE EXISTS (
           SELECT 1 FROM accounts WHERE account_id = ? AND password_version = ? AND enabled = 1
         )
         AND NOT EXISTS (
           SELECT 1 FROM operation_outcomes WHERE account_id = ? AND op_id = ?
         )`,
      ).bind(
        auth.accountId,
        ticket.opId,
        newPwVer,
        nowStr,
        outcomeExp,
        auth.accountId,
        ticket.basePasswordVersion,
        auth.accountId,
        ticket.opId,
      ),
      // Keep ONLY the initiating device's session updated to newPwVer (A27/A38);
      // all other device_auths rows stay at old password_version so A42 locks them immediately!
      env.DB.prepare(
        `UPDATE device_auths
         SET password_version = ?, last_seen_at = ?
         WHERE device_auth_id = ? AND account_id = ?
           AND EXISTS (
             SELECT 1 FROM operation_outcomes
             WHERE account_id = ? AND op_id = ? AND outcome = 'Committed'
           )`,
      ).bind(newPwVer, nowStr, auth.deviceAuthId, auth.accountId, auth.accountId, ticket.opId),
      env.DB.prepare(
        `UPDATE accounts
         SET auth_verifier_hash = ?,
             auth_salt = ?,
             kdf_salt = ?,
             kdf_memory_kib = ?,
             kdf_iterations = ?,
             kdf_parallelism = ?,
             wrapped_vault_key_nonce = ?,
             wrapped_vault_key_ct = ?,
             password_version = ?,
             last_pw_change_op_id = ?,
             updated_at = ?
         WHERE account_id = ? AND password_version = ? AND enabled = 1
           AND EXISTS (
             SELECT 1 FROM operation_outcomes
             WHERE account_id = ? AND op_id = ? AND outcome = 'Committed'
           )`,
      ).bind(
        newAuthHash,
        newAuthSalt,
        d.newKdfSalt,
        newKdfMemoryKib,
        newKdfIterations,
        newKdfParallelism,
        d.newWrappedVaultKey.nonce,
        d.newWrappedVaultKey.ciphertext,
        newPwVer,
        ticket.opId,
        nowStr,
        auth.accountId,
        ticket.basePasswordVersion,
        auth.accountId,
        ticket.opId,
      ),
    ]);

    if ((writeRes[2]?.meta.changes ?? 0) === 1) {
      return jsonResponse(
        env,
        200,
        { outcome: "Committed", newPasswordVersion: newPwVer },
        "PW_CHANGE_OK",
      );
    }
  }

  return jsonResponse(env, 409, { code: "CONCURRENT_CONFLICT" }, "CONCURRENT_CONFLICT");
}

/** GET /api/devices — List active device authorizations for the signed-in account. */
export async function handleListDevices(env: WorkerEnv, auth: AuthContext): Promise<RouteResult> {
  const res = await env.DB.prepare(
    `SELECT device_auth_id, account_id, device_label, created_at, last_seen_at
     FROM device_auths WHERE account_id = ? ORDER BY created_at ASC`,
  )
    .bind(auth.accountId)
    .all<DeviceRow>();

  return jsonResponse(
    env,
    200,
    {
      devices: res.results.map((r) => ({
        deviceAuthId: r.device_auth_id,
        deviceLabel: r.device_label,
        createdAt: r.created_at,
        lastSeenAt: r.last_seen_at,
        isCurrentDevice: r.device_auth_id === auth.deviceAuthId,
      })),
    },
    "DEVICES_LIST_OK",
  );
}

/** POST /api/devices/revoke — A13/A19/A21 single-device revocation with fresh master password check. */
export async function handleRevokeDevice(
  request: Request,
  env: WorkerEnv,
  core: WorkerCore,
  auth: AuthContext,
): Promise<RouteResult> {
  const parsed = await readBoundedJson<{
    targetDeviceAuthId?: unknown;
    currentAuthVerifier?: unknown;
  }>(request, MAX_CONTROL_BODY_BYTES);
  if (!parsed.ok) return jsonResponse(env, parsed.status, { code: parsed.code }, parsed.code);
  const { targetDeviceAuthId, currentAuthVerifier } = parsed.data;
  if (!isValidUuid(targetDeviceAuthId) || typeof currentAuthVerifier !== "string") {
    return jsonResponse(env, 400, { code: "INVALID_REVOKE_BODY" }, "INVALID_REVOKE_BODY");
  }

  if (targetDeviceAuthId.toLowerCase() === auth.deviceAuthId.toLowerCase()) {
    return jsonResponse(env, 409, { code: "CANNOT_REVOKE_CURRENT_DEVICE" }, "CANNOT_REVOKE_CURRENT_DEVICE");
  }

  const acct = auth.account!;
  const passwordVerified = await verifyAuthVerifier(
    currentAuthVerifier,
    acct.auth_salt,
    acct.auth_verifier_hash,
  );
  const target = await env.DB.prepare(
    `SELECT device_auth_id, account_id FROM device_auths WHERE device_auth_id = ?`,
  )
    .bind(targetDeviceAuthId.toLowerCase())
    .first<{ device_auth_id: string; account_id: string }>();

  const decision = core.evaluateDeviceRevocation(
    auth.accountId,
    target !== null,
    target?.account_id ?? null,
    passwordVerified,
  );
  if (decision.kind === "Reject") {
    const status = decision.code === "invalid_current_password" ? 403 : 404;
    return jsonResponse(env, status, { code: decision.code }, decision.code.toUpperCase());
  }

  const nowStr = isoUtc(nowDate(env));
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO device_revocation_markers (device_auth_id, account_id, revoked_at)
       VALUES (?, ?, ?)`,
    ).bind(target!.device_auth_id, auth.accountId, nowStr),
    env.DB.prepare(
      `DELETE FROM device_auths WHERE device_auth_id = ? AND account_id = ?`,
    ).bind(target!.device_auth_id, auth.accountId),
  ]);

  return jsonResponse(env, 200, { ok: true, revokedDeviceAuthId: target!.device_auth_id }, "DEVICE_REVOKED");
}
