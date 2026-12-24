import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  cancelAdminInvite,
  demoteAdmin,
  issueAdminInvite,
  listAccounts,
  promoteMember,
} from "../cli/owner_ops.ts";
import {
  RemoteD1Database,
  interpolateSql,
  parseWranglerD1Json,
  resolveWranglerTarget,
  sqlLiteral,
  stripJsoncComments,
} from "../cli/remote_d1.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(root, "worker", "migrations", "0001_init.sql");
const wranglerConfigPath = path.join(root, "worker", "wrangler.jsonc");
const workerWasmPath = path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm");

test("stripJsoncComments and resolveWranglerTarget resolve production and staging D1 targets", () => {
  const sample = `{
    // line comment with "https://example.test"
    "name": "pwdmngr",
    /* block comment */
    "vars": { "CORS_ORIGIN": "https://pwdmngr.example.test/" },
    "d1_databases": [{ "binding": "DB", "database_name": "prod-db", "database_id": "1111" }]
  }`;
  const stripped = JSON.parse(stripJsoncComments(sample)) as { vars: { CORS_ORIGIN: string } };
  assert.equal(stripped.vars.CORS_ORIGIN, "https://pwdmngr.example.test/");

  const sampleTarget = resolveWranglerTarget(sample);
  assert.equal(sampleTarget.origin, "https://pwdmngr.example.test");

  const configText = fs.readFileSync(wranglerConfigPath, "utf8");
  const prod = resolveWranglerTarget(configText);
  assert.equal(prod.workerName, "pwdmngr");
  assert.equal(prod.databaseName, "pwdmngr-db");
  assert.notEqual(prod.databaseId, "00000000-0000-0000-0000-000000000000");
  assert.equal(prod.origin, "https://pwdmngr.nikolay-bobrovskiy.workers.dev");

  const staging = resolveWranglerTarget(configText, "staging");
  assert.equal(staging.workerName, "pwdmngr-staging");
  assert.equal(staging.databaseName, "pwdmngr-staging-db");
  assert.equal(staging.databaseId, "154685b3-77b4-44d6-be50-e87d479755a6");
  assert.equal(staging.origin, "https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev");

  assert.throws(() => resolveWranglerTarget(configText, "nonexistent"), /Unknown Wrangler environment/);
});

test("sqlLiteral and interpolateSql safely escape strings and guard placeholders", () => {
  assert.equal(sqlLiteral(null), "NULL");
  assert.equal(sqlLiteral(true), "1");
  assert.equal(sqlLiteral(false), "0");
  assert.equal(sqlLiteral(42), "42");
  assert.equal(sqlLiteral("O'Reilly"), "'O''Reilly'");
  assert.throws(() => sqlLiteral(Number.NaN), /Non-finite/);
  assert.throws(() => sqlLiteral("bad\0nul"), /NUL byte/);
  assert.throws(() => sqlLiteral(undefined), /Unsupported/);

  const rendered = interpolateSql(
    `-- ? inside comment
     SELECT 'literal ? ''quoted''' AS s, /* ? block */ col
     FROM t WHERE a = ? AND b = ?;`,
    ["x'y", 7],
  );
  assert.equal(
    rendered,
    `-- ? inside comment
     SELECT 'literal ? ''quoted''' AS s, /* ? block */ col
     FROM t WHERE a = 'x''y' AND b = 7`,
  );

  assert.throws(() => interpolateSql("SELECT * FROM t WHERE a = ?", []), /exceeds/);
  assert.throws(() => interpolateSql("SELECT * FROM t", [1]), /Unused/);
  assert.throws(() => interpolateSql("SELECT 1; DROP TABLE accounts", []), /single SQL statement/);
});

test("parseWranglerD1Json validates array length and success flags", () => {
  const valid = JSON.stringify([
    { results: [{ cnt: 2 }], success: true, meta: { changes: 0, rows_read: 2 } },
    { results: [], success: true, meta: { changes: 1, rows_written: 1 } },
  ]);
  const res = parseWranglerD1Json(valid, 2);
  assert.equal(res.length, 2);
  assert.deepEqual(res[0].results, [{ cnt: 2 }]);
  assert.equal(res[1].meta.changes, 1);

  assert.throws(() => parseWranglerD1Json(valid, 1), /returned 2 result/);
  assert.throws(
    () => parseWranglerD1Json(JSON.stringify([{ results: [], success: false, meta: {} }]), 1),
    /failed/,
  );
  assert.throws(() => parseWranglerD1Json("not-json", 1), /Failed to parse/);
});

test("RemoteD1Database executes owner_ops cleanly across batch and single statements", async () => {
  const sqlite = new SqliteD1Database(":memory:");
  sqlite.applyMigrationFile(migrationPath);
  const core = await loadWorkerCore(fs.readFileSync(workerWasmPath));

  // Emulate wrangler d1 execute --remote --json --command against an in-memory SQLite DB.
  const executedSql: string[] = [];
  const remoteDb = new RemoteD1Database({
    databaseName: "pwdmngr-db",
    workerDir: path.join(root, "worker"),
    executor: async (batchSql, expectedCount) => {
      executedSql.push(batchSql);
      const stmts = batchSql
        .split(/;\n/)
        .map((s) => s.trim().replace(/;+$/, ""))
        .filter(Boolean);
      assert.equal(stmts.length, expectedCount);
      const out = [];
      for (const s of stmts) {
        out.push(await sqlite.prepare(s).all());
      }
      return out;
    },
  });

  try {
    const inv1 = await issueAdminInvite(remoteDb, new Date("2026-12-24T13:00:00Z"));
    assert.equal(inv1.replacedPriorCount, 0);
    assert.equal(inv1.expiresAt, "2026-12-24T13:15:00Z");
    assert.ok(inv1.token.length >= 32);
    // Security invariant: raw invite token must never appear in executed SQL!
    assert.ok(!executedSql.some((s) => s.includes(inv1.token)));

    const inv2 = await issueAdminInvite(remoteDb, new Date("2026-12-24T13:01:00Z"));
    assert.equal(inv2.replacedPriorCount, 1);
    assert.ok(!executedSql.some((s) => s.includes(inv2.token)));

    const cancelled = await cancelAdminInvite(remoteDb, new Date("2026-12-24T13:02:00Z"));
    assert.equal(cancelled.cancelledCount, 1);

    // Seed two accounts to verify listAccounts, promoteMember, and demoteAdmin via RemoteD1Database
    const adminId = "11111111-1111-4111-8111-111111111111";
    const memberId = "22222222-2222-4222-8222-222222222222";
    for (const [id, user, isAdmin] of [
      [adminId, "alice", 1],
      [memberId, "bob", 0],
    ] as const) {
      await sqlite
        .prepare(
          `INSERT INTO accounts (
             account_id, username, auth_verifier_hash, auth_salt, kdf_salt,
             wrapped_vault_key_nonce, wrapped_vault_key_ct, enabled, is_admin, created_at, updated_at
           ) VALUES (?, ?, 'h', 's', 'k', 'n', 'c', 1, ?, '2026-12-24T13:00:00Z', '2026-12-24T13:00:00Z')`,
        )
        .bind(id, user, isAdmin)
        .run();
    }

    const accounts = await listAccounts(remoteDb);
    assert.equal(accounts.length, 2);
    assert.equal(accounts[0].username, "alice");
    assert.equal(accounts[0].isAdmin, true);
    assert.equal(accounts[1].username, "bob");
    assert.equal(accounts[1].isAdmin, false);

    // Last admin cannot be demoted (A29)
    const blockedDemote = await demoteAdmin(remoteDb, core, adminId, new Date("2026-12-24T13:03:00Z"));
    assert.equal(blockedDemote.ok, false);

    // Promote bob, then demote alice
    const promoted = await promoteMember(remoteDb, core, memberId, new Date("2026-12-24T13:04:00Z"));
    assert.deepEqual(promoted, { ok: true, accountId: memberId });

    const demoted = await demoteAdmin(remoteDb, core, adminId, new Date("2026-12-24T13:05:00Z"));
    assert.equal(demoted.ok, true);
  } finally {
    sqlite.close();
  }
});
