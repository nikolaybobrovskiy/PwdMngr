import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import { hashAuthVerifier } from "../worker/src/crypto_hmac.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

const now = "2026-07-01T10:00:00Z";
const verifier = "synthetic-test-verifier";
async function fixture() {
  const db = new SqliteD1Database();
  db.applyMigrationFile(new URL("../worker/migrations/0001_init.sql", import.meta.url).pathname.replace(/^\/(\w:)/, "$1"));
  const core = await loadWorkerCore(fs.readFileSync(new URL("../generated/ak0/WorkerCore/WorkerCore.wasm", import.meta.url)));
  const handler = createWorkerHandler(async () => core);
  const env = { DB: db, TICKET_HMAC_KEY: "synthetic-test-key-at-least-32-bytes", MIN_SYNC_VERSION: "1", ALLOW_TEST_BOOTSTRAP: "true", now: () => new Date(now), logSink: () => {} };
  async function api(method: string, route: string, token?: string, body?: unknown) {
    const response = await handler(new Request(`https://test.invalid${route}`, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }), env);
    return { status: response.status, data: await response.json() as any };
  }
  async function account(name: string, admin = false) {
    const r = await api("POST", "/api/test/bootstrap", undefined, { username: name });
    assert.equal(r.status, 201);
    db.raw.prepare("UPDATE accounts SET is_admin = ?, auth_salt = ?, auth_verifier_hash = ? WHERE account_id = ?").run(admin ? 1 : 0, "fixture-salt", await hashAuthVerifier(verifier, "fixture-salt"), r.data.accountId);
    return r.data as { accountId: string; deviceAuthId: string; token: string };
  }
  return { db, api, account };
}

test("status reflects current active role, preserving snapshot fields", async () => {
  const h = await fixture(); try {
    const a = await h.account("statusadmin", true);
    let r = await h.api("GET", "/api/status", a.token);
    assert.equal(r.data.status, "Active"); assert.equal(r.data.isAdmin, true); assert.equal(r.data.passwordVersion, 1);
    h.db.raw.prepare("UPDATE accounts SET is_admin = 0 WHERE account_id = ?").run(a.accountId);
    r = await h.api("GET", "/api/status", a.token); assert.equal(r.data.isAdmin, false);
    h.db.raw.prepare("UPDATE accounts SET is_admin = 1, enabled = 0 WHERE account_id = ?").run(a.accountId);
    r = await h.api("GET", "/api/status", a.token); assert.equal(r.data.isAdmin, false);
  } finally { h.db.close(); }
});

test("current device cannot be revoked; list reports creation date", async () => {
  const h = await fixture(); try {
    const a = await h.account("deviceowner");
    h.db.raw.prepare("UPDATE device_auths SET last_seen_at = ? WHERE device_auth_id = ?").run("2026-07-02T10:00:00.000Z", a.deviceAuthId);
    const devices = await h.api("GET", "/api/devices", a.token);
    assert.equal(devices.data.devices[0].createdAt, now); assert.equal(devices.data.devices[0].isCurrentDevice, true);
    const r = await h.api("POST", "/api/devices/revoke", a.token, { targetDeviceAuthId: a.deviceAuthId.toUpperCase(), currentAuthVerifier: verifier });
    assert.equal(r.status, 409); assert.equal((await h.api("GET", "/api/status", a.token)).data.status, "Active");
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM device_revocation_markers").get()!.n, 0);
  } finally { h.db.close(); }
});

test("invitations list complete, scoped and active first; cancellation guarded", async () => {
  const h = await fixture(); try {
    const a = await h.account("invadmin", true), b = await h.account("otheradmin", true), member = await h.account("invuser");
    const insert = h.db.raw.prepare("INSERT INTO invitations (invite_id,token_hash,role,created_by_account_id,created_at,expires_at,redeemed_at,cancelled_at) VALUES (?,?,?,?,?,?,?,?)");
    const add = (owner: string, created: string, expires: string, redeemed: string | null = null, cancelled: string | null = null, role = "member") => { const id = crypto.randomUUID(); insert.run(id,id,role,owner,created,expires,redeemed,cancelled); return id; };
    for (let i = 0; i < 105; i++) add(a.accountId, `2026-06-01T00:${String(Math.floor(i/60)).padStart(2,"0")}:${String(i%60).padStart(2,"0")}.000Z`, "2026-06-02T00:00:00.000Z");
    const active = add(a.accountId, "2026-06-01T00:00:00.000Z", "2026-07-02T00:00:00.000Z");
    const foreign = add(b.accountId, now, "2026-07-02T00:00:00.000Z");
    const expired = add(a.accountId, now, "2026-06-30T00:00:00.000Z");
    const used = add(a.accountId, now, "2026-07-02T00:00:00.000Z", now);
    const cancelled = add(a.accountId, now, "2026-07-02T00:00:00.000Z", null, now);
    const adminInvite = add(a.accountId, now, "2026-07-02T00:00:00.000Z", null, null, "admin");
    const list = await h.api("GET", "/api/admin/invites", a.token);
    assert.equal(list.status, 200); assert.equal(list.data.serverNow, now); assert.equal(list.data.invites.length, 109); assert.equal(list.data.invites[0].inviteId, active);
    assert.equal((await h.api("GET", "/api/admin/invites", member.token)).status, 403);
    for (const id of [foreign, expired, used, cancelled, adminInvite]) assert.equal((await h.api("POST", "/api/admin/invites/cancel", a.token, { inviteId: id })).status, 404, id);
    const [x,y] = await Promise.all([h.api("POST", "/api/admin/invites/cancel", a.token, { inviteId: active }), h.api("POST", "/api/admin/invites/cancel", a.token, { inviteId: active })]);
    assert.deepEqual([x.status,y.status].sort(), [200,404]);
  } finally { h.db.close(); }
});

test("disable and restore preserve account data and deny unauthorized actions", async () => {
  const h = await fixture(); try {
    const a = await h.account("familyadmin", true), m = await h.account("familymember"), other = await h.account("othermember");
    h.db.raw.prepare("INSERT INTO vault_entries VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(m.accountId,1,crypto.randomUUID(),"UpsertEntry",0,now,now,now,1,"nonce","ciphertext");
    const body = { targetAccountId: m.accountId, enabled: false };
    assert.equal((await h.api("POST", "/api/admin/members/disable", other.token, body)).status, 403);
    assert.equal((await h.api("POST", "/api/admin/members/disable", a.token, { targetAccountId: a.accountId, enabled: false })).status, 409);
    assert.equal((await h.api("POST", "/api/admin/members/disable", a.token, body)).status, 200);
    assert.notEqual((await h.api("GET", "/api/status", m.token)).data.status, "Active");
    assert.equal((await h.api("POST", "/api/admin/members/disable", a.token, { ...body, enabled: true })).status, 200);
    assert.equal((await h.api("GET", "/api/status", m.token)).data.status, "Active");
    assert.equal(h.db.raw.prepare("SELECT ciphertext FROM vault_entries WHERE account_id = ?").get(m.accountId)!.ciphertext, "ciphertext");
    assert.equal((await h.api("POST", "/api/admin/members/delete", a.token, { targetAccountId: m.accountId, targetUsername: "familymember", adminAuthVerifier: "wrong", confirmIrreversible: true })).status, 403);
    assert.equal(h.db.raw.prepare("SELECT count(*) AS n FROM accounts WHERE account_id = ?").get(m.accountId)!.n, 1);
  } finally { h.db.close(); }
});
