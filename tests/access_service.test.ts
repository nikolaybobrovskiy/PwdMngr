import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { issueAdminInvite } from "../cli/owner_ops.ts";
import { base64ToBytes, bytesToBase64, loadClientCore } from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { registerFromInvite, signInOnline, type AuthSessionBundle } from "../web/src/adapters/accountFlow.ts";
import { deriveArgon2idDisposable, type KdfParams } from "../web/src/adapters/kdf.ts";
import { executeAccess, type AccessContext } from "../web/src/worker/accessService.ts";
import type { AccessRequest } from "../web/src/access.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import type { WorkerEnv } from "../worker/src/types.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p: string[]) => fs.readFileSync(path.join(root, ...p));
const clientWasm = read("generated", "ak0", "ClientCore", "ClientCore.wasm");
const workerWasm = read("generated", "ak0", "WorkerCore", "WorkerCore.wasm");
const kdfWasm = read("generated", "ak0", "Kdf", "ak0_wasm_kdf.wasm");
const TEST_KDF: KdfParams = { memoryKib: 256, iterations: 2, parallelism: 1 };
const BASE = "https://pwdmngr.local";
const ADMIN_PW = "AdminЁPassphrase#2026!";
const MEMBER_PW = "MemberЁPassphrase#2026!";

async function setup() {
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(path.join(root, "worker", "migrations", "0001_init.sql"));
  let clock = new Date("2026-07-01T10:00:00Z");
  const clientCore = await loadClientCore(clientWasm);
  const workerCore = await loadWorkerCore(workerWasm);
  const handler = createWorkerHandler(async () => workerCore);
  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "access-service-synthetic-test-hmac-key-32b+",
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "false",
    now: () => clock,
    logSink: () => {},
  };
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(input instanceof Request ? input : new Request(String(input), init), env);

  const common = { core: clientCore, kdfWasmSource: kdfWasm, apiBaseUrl: BASE, kdfParams: TEST_KDF, fetchFn };
  const adminInv = await issueAdminInvite(db, clock);
  const reg = await registerFromInvite({ ...common, inviteToken: adminInv.token, username: "admin_one", password: ADMIN_PW, deviceLabel: "admin-laptop" });
  if (!reg.ok) throw new Error("admin reg failed");
  const admin = reg.session;

  const calls: { method: string; path: string; body?: unknown }[] = [];
  function ctxFor(s: AuthSessionBundle, over: Partial<AccessContext> = {}): AccessContext {
    return {
      accountId: s.accountId,
      deviceAuthId: s.deviceAuthId,
      isAdmin: s.isAdmin,
      isCurrent: () => true,
      verify: async (pw) => {
        const kdf = await deriveArgon2idDisposable(kdfWasm, pw, base64ToBytes(s.kdfSaltB64), s.kdfParams);
        const v = clientCore.deriveAccountAuthVerifier(bytesToBase64(kdf.key), s.accountId);
        kdf.key.fill(0);
        return v.ok ? v.value : null;
      },
      api: async (method, p, body) => {
        calls.push({ method, path: p, body });
        const resp = await fetchFn(`${BASE}${p}`, {
          method,
          headers: { authorization: `Bearer ${s.token}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { ok: resp.ok, status: resp.status, data: await resp.json().catch(() => null) };
      },
      ...over,
    };
  }

  const adminCtx = ctxFor(admin);
  const issued = await executeAccess({ kind: "issueInvite" }, adminCtx);
  assert.equal(issued.ok, true);
  if (!issued.ok || issued.kind !== "issueInvite") throw new Error("unreachable");
  const mreg = await registerFromInvite({ ...common, inviteToken: issued.token, username: "Member_Bob", password: MEMBER_PW, deviceLabel: "bob-phone" });
  if (!mreg.ok) throw new Error("member reg failed");
  const member = mreg.session;
  const second = await signInOnline({ core: clientCore, kdfWasmSource: kdfWasm, apiBaseUrl: BASE, username: "admin_one", password: ADMIN_PW, deviceLabel: "admin-phone", fetchFn });
  if (!second.ok) throw new Error("second device failed");
  return { db, admin, member, adminPhone: second.session, ctxFor, calls, advance: (s: number) => (clock = new Date(clock.getTime() + s * 1000)) };
}

const fakeCtx = (api: AccessContext["api"], over: Partial<AccessContext> = {}): AccessContext => ({
  accountId: "11111111-1111-4111-8111-111111111111",
  deviceAuthId: "22222222-2222-4222-8222-222222222222",
  isAdmin: true,
  isCurrent: () => true,
  verify: async () => "verifier",
  api,
  ...over,
});

test("devices: allowlisted list, owner password revoke, current device protected", async () => {
  const h = await setup();
  const ctx = h.ctxFor(h.admin);
  const list = await executeAccess({ kind: "devices" }, ctx);
  assert.equal(list.ok, true);
  if (!list.ok || list.kind !== "devices") throw new Error("unreachable");
  assert.equal(list.devices.length, 2);
  for (const d of list.devices) assert.deepEqual(Object.keys(d).sort(), ["createdAt", "deviceAuthId", "deviceLabel", "isCurrentDevice"]);
  assert.equal(list.devices.find((d) => d.isCurrentDevice)?.deviceAuthId, h.admin.deviceAuthId);

  h.calls.length = 0;
  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: h.admin.deviceAuthId.toUpperCase(), password: ADMIN_PW }, ctx), { ok: false, code: "blocked" });
  assert.equal(h.calls.length, 0);

  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: h.adminPhone.deviceAuthId, password: "Wrong#Passphrase2026!" }, ctx), { ok: false, code: "invalid_current_password" });
  // Another account's device is not visible.
  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: h.member.deviceAuthId, password: ADMIN_PW }, ctx), { ok: false, code: "not_found" });

  h.calls.length = 0;
  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: h.adminPhone.deviceAuthId, password: ADMIN_PW }, ctx), { ok: true, kind: "revoke" });
  const body = h.calls[0].body as Record<string, unknown>;
  assert.deepEqual(Object.keys(body).sort(), ["currentAuthVerifier", "targetDeviceAuthId"]);
  assert.notEqual(body.currentAuthVerifier, ADMIN_PW);
  // Revoked device session is gone.
  assert.deepEqual(await executeAccess({ kind: "devices" }, h.ctxFor(h.adminPhone)), { ok: false, code: "session_expired" });
});

test("family: admin only, enable/disable by target id, self protected, delete needs typed username + password", async () => {
  const h = await setup();
  const ctx = h.ctxFor(h.admin);
  const memberCtx = h.ctxFor(h.member);

  h.calls.length = 0;
  for (const req of [{ kind: "members" }, { kind: "invites" }, { kind: "issueInvite" }] as AccessRequest[]) {
    assert.deepEqual(await executeAccess(req, memberCtx), { ok: false, code: "admin_required" });
  }
  assert.equal(h.calls.length, 0);
  // Server also enforces it when the local flag is stale.
  assert.deepEqual(await executeAccess({ kind: "members" }, { ...memberCtx, isAdmin: true }), { ok: false, code: "admin_required" });

  const members = await executeAccess({ kind: "members" }, ctx);
  if (!members.ok || members.kind !== "members") throw new Error("members failed");
  assert.equal(members.members.length, 2);
  for (const m of members.members) assert.deepEqual(Object.keys(m).sort(), ["accountId", "createdAt", "enabled", "isAdmin", "username"]);

  assert.deepEqual(await executeAccess({ kind: "setEnabled", targetAccountId: h.admin.accountId, enabled: false }, ctx), { ok: false, code: "blocked" });
  assert.deepEqual(await executeAccess({ kind: "deleteMember", targetAccountId: h.admin.accountId, targetUsername: "admin_one", password: ADMIN_PW }, ctx), { ok: false, code: "blocked" });

  assert.deepEqual(await executeAccess({ kind: "setEnabled", targetAccountId: h.member.accountId, enabled: false }, ctx), { ok: true, kind: "setEnabled" });
  assert.deepEqual(await executeAccess({ kind: "devices" }, memberCtx), { ok: false, code: "blocked" });
  assert.deepEqual(await executeAccess({ kind: "setEnabled", targetAccountId: h.member.accountId, enabled: true }, ctx), { ok: true, kind: "setEnabled" });
  assert.deepEqual(await executeAccess({ kind: "setEnabled", targetAccountId: "33333333-3333-4333-8333-333333333333", enabled: false }, ctx), { ok: false, code: "not_found" });

  const del = { kind: "deleteMember", targetAccountId: h.member.accountId } as const;
  assert.deepEqual(await executeAccess({ ...del, targetUsername: "someone_else", password: ADMIN_PW }, ctx), { ok: false, code: "invalid_username" });
  assert.deepEqual(await executeAccess({ ...del, targetUsername: "member_bob", password: "Wrong#Passphrase2026!" }, ctx), { ok: false, code: "invalid_current_password" });
  h.calls.length = 0;
  assert.deepEqual(await executeAccess({ ...del, targetUsername: "member_bob", password: ADMIN_PW }, ctx), { ok: true, kind: "deleteMember" });
  assert.equal(h.calls[0].path, "/api/admin/members/delete");
  assert.equal((h.calls[0].body as Record<string, unknown>).confirmIrreversible, true);
  assert.deepEqual(await executeAccess({ ...del, targetUsername: "member_bob", password: ADMIN_PW }, ctx), { ok: false, code: "not_found" });
});

test("invites: full list without tokens, serverNow fallback, cancel twice -> changed", async () => {
  const h = await setup();
  const ctx = h.ctxFor(h.admin);
  const issued = await executeAccess({ kind: "issueInvite" }, ctx);
  if (!issued.ok || issued.kind !== "issueInvite") throw new Error("issue failed");
  assert.deepEqual(Object.keys(issued).sort(), ["expiresAt", "inviteId", "kind", "ok", "token"]);
  const list = await executeAccess({ kind: "invites" }, ctx);
  if (!list.ok || list.kind !== "invites") throw new Error("list failed");
  assert.equal(list.invites.length, 2); // redeemed + fresh
  assert.ok(!JSON.stringify(list).includes(issued.token));
  assert.ok(!Number.isNaN(Date.parse(list.serverNow)));
  assert.deepEqual(await executeAccess({ kind: "cancelInvite", inviteId: issued.inviteId }, ctx), { ok: true, kind: "cancelInvite" });
  assert.deepEqual(await executeAccess({ kind: "cancelInvite", inviteId: issued.inviteId }, ctx), { ok: false, code: "changed" });

  const withNow = await executeAccess({ kind: "invites" }, fakeCtx(async () => ({ ok: true, status: 200, data: { invites: [], serverNow: "2026-07-01T10:00:00.000Z", extra: 1 } })));
  assert.deepEqual(withNow, { ok: true, kind: "invites", invites: [], serverNow: "2026-07-01T10:00:00.000Z" });
});

test("contract: unsupported/forged requests, no arbitrary path, isCurrent rechecks, uncertain on lost POST", async () => {
  const seen: string[] = [];
  const api: AccessContext["api"] = async (m, p) => {
    seen.push(`${m} ${p}`);
    return { ok: true, status: 200, data: { devices: [] } };
  };
  assert.deepEqual(await executeAccess({ kind: "promote" } as unknown as AccessRequest, fakeCtx(api)), { ok: false, code: "unknown" });
  await executeAccess({ kind: "devices", path: "/api/admin/members/delete" } as unknown as AccessRequest, fakeCtx(api));
  assert.deepEqual(seen, ["GET /api/devices"]);

  // Stale before start / after verify / after response.
  assert.deepEqual(await executeAccess({ kind: "devices" }, fakeCtx(api, { isCurrent: () => false })), { ok: false, code: "changed" });
  let n = 0;
  const flip = () => n++ === 0;
  seen.length = 0;
  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: "33333333-3333-4333-8333-333333333333", password: "x" }, fakeCtx(api, { isCurrent: flip })), { ok: false, code: "changed" });
  assert.equal(seen.length, 0);
  n = 0;
  const flip2 = () => n++ < 1;
  assert.deepEqual(await executeAccess({ kind: "setEnabled", targetAccountId: "33333333-3333-4333-8333-333333333333", enabled: true }, fakeCtx(api, { isCurrent: flip2 })), { ok: false, code: "changed", uncertain: true });

  const throwing: AccessContext["api"] = async () => { throw new Error("net"); };
  assert.deepEqual(await executeAccess({ kind: "devices" }, fakeCtx(throwing)), { ok: false, code: "offline" });
  assert.deepEqual(await executeAccess({ kind: "issueInvite" }, fakeCtx(throwing)), { ok: false, code: "offline", uncertain: true });
  const s503: AccessContext["api"] = async () => ({ ok: false, status: 503, data: null });
  assert.deepEqual(await executeAccess({ kind: "cancelInvite", inviteId: "33333333-3333-4333-8333-333333333333" }, fakeCtx(s503)), { ok: false, code: "unavailable", uncertain: true });
  // Wrong target in response is not treated as success.
  const wrong: AccessContext["api"] = async () => ({ ok: true, status: 200, data: { ok: true, revokedDeviceAuthId: "44444444-4444-4444-8444-444444444444" } });
  assert.deepEqual(await executeAccess({ kind: "revoke", targetDeviceAuthId: "33333333-3333-4333-8333-333333333333", password: "x" }, fakeCtx(wrong)), { ok: false, code: "unknown", uncertain: true });
  // Private fields are dropped.
  const leaky: AccessContext["api"] = async () => ({ ok: true, status: 200, data: { members: [{ accountId: "33333333-3333-4333-8333-333333333333", username: "u", enabled: true, isAdmin: false, createdAt: "2026-07-01T10:00:00Z", auth_verifier_hash: "secret" }] } });
  const m = await executeAccess({ kind: "members" }, fakeCtx(leaky));
  assert.ok(m.ok && !JSON.stringify(m).includes("secret"));
});
