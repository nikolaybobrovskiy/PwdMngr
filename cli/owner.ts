import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { SqliteD1Database } from "../tests/helpers/sqlite_d1.ts";
import {
  cancelAdminInvite,
  demoteAdmin,
  issueAdminInvite,
  listAccounts,
  promoteMember,
} from "./owner_ops.ts";

/**
 * Owner-only maintenance CLI (A30, A31, A32, A33, A37).
 * Usage:
 *   node cli/owner.ts --db <sqlite-file> issue-admin-invite
 *   node cli/owner.ts --db <sqlite-file> cancel-admin-invite
 *   node cli/owner.ts --db <sqlite-file> promote-member <account_id>
 *   node cli/owner.ts --db <sqlite-file> demote-admin <account_id>
 *   node cli/owner.ts --db <sqlite-file> list-accounts
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(root, "worker", "migrations", "0001_init.sql");
const workerWasmPath = path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm");

function usage(): never {
  console.error(
    [
      "PwdMngr Owner Maintenance CLI (A30-A33, A37)",
      "Usage: node cli/owner.ts --db <path-to-d1-sqlite> <command> [arg]",
      "Commands:",
      "  issue-admin-invite            Issue single-use 15m admin invite (replaces prior unused link)",
      "  cancel-admin-invite           Cancel any outstanding unused admin invite",
      "  promote-member <account_id>   Promote an existing active member to administrator",
      "  demote-admin <account_id>     Demote an administrator (enforces A29 & cancels their unused invites)",
      "  list-accounts                 List accounts (metadata only; no secrets)",
    ].join("\n"),
  );
  process.exit(2);
}

async function main() {
  const args = process.argv.slice(2);
  let dbPath = "";
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--db" && args[i + 1]) {
      dbPath = args[++i];
    } else {
      rest.push(args[i]);
    }
  }
  const cmd = rest[0];
  if (!dbPath || !cmd) usage();

  const db = new SqliteD1Database(dbPath);
  db.applyMigrationFile(migrationPath);
  const core = await loadWorkerCore(fs.readFileSync(workerWasmPath));

  try {
    if (cmd === "issue-admin-invite") {
      const res = await issueAdminInvite(db);
      console.log(
        JSON.stringify(
          {
            inviteId: res.inviteId,
            expiresAt: res.expiresAt,
            replacedPriorCount: res.replacedPriorCount,
            note: "Copy this single-use token privately; it is NOT stored in plaintext or logs.",
            token: res.token,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (cmd === "cancel-admin-invite") {
      console.log(JSON.stringify(await cancelAdminInvite(db), null, 2));
      return;
    }
    if (cmd === "promote-member") {
      const target = rest[1];
      if (!target) usage();
      const res = await promoteMember(db, core, target);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (cmd === "demote-admin") {
      const target = rest[1];
      if (!target) usage();
      const res = await demoteAdmin(db, core, target);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (cmd === "list-accounts") {
      console.log(JSON.stringify({ accounts: await listAccounts(db) }, null, 2));
      return;
    }
    usage();
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error("Owner CLI error:", err instanceof Error ? err.message : "unknown");
  process.exit(1);
});
