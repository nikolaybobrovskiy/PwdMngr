import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { SqliteD1Database } from "../tests/helpers/sqlite_d1.ts";
import type { D1DatabaseLike } from "../worker/src/types.ts";
import {
  cancelAdminInvite,
  demoteAdmin,
  issueAdminInvite,
  listAccounts,
  promoteMember,
} from "./owner_ops.ts";
import { RemoteD1Database, resolveWranglerTarget } from "./remote_d1.ts";

/**
 * Owner-only maintenance CLI (A30, A31, A32, A33, A37).
 * Usage:
 *   node cli/owner.ts --db <sqlite-file> [--origin <https://...>] <command> [arg]
 *   node cli/owner.ts --remote [--env <name>] [--d1 <database_name>] [--origin <https://...>] <command> [arg]
 * Commands:
 *   issue-admin-invite            Issue single-use 15m admin invite (replaces prior unused link)
 *   cancel-admin-invite           Cancel any outstanding unused admin invite
 *   promote-member <account_id>   Promote an existing active member to administrator
 *   demote-admin <account_id>     Demote an administrator (enforces A29 & cancels their unused invites)
 *   list-accounts                 List accounts (metadata only; no secrets)
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker");
const wranglerConfigPath = path.join(workerDir, "wrangler.jsonc");
const migrationPath = path.join(workerDir, "migrations", "0001_init.sql");
const workerWasmPath = path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm");

function usage(): never {
  console.error(
    [
      "PwdMngr Owner Maintenance CLI (A30-A33, A37)",
      "Usage:",
      "  node cli/owner.ts --db <path-to-d1-sqlite> [--origin <https://...>] <command> [arg]",
      "  node cli/owner.ts --remote [--env <name>] [--d1 <database_name>] [--origin <https://...>] <command> [arg]",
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

function normalizeOrigin(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid --origin URL: ${raw}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported --origin protocol: ${parsed.protocol}`);
  }
  return parsed.origin;
}

async function main() {
  const args = process.argv.slice(2);
  let dbPath = "";
  let isRemote = false;
  let envName = "";
  let d1Name = "";
  let originOverride = "";
  const rest: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--db" && args[i + 1]) {
      dbPath = args[++i];
    } else if (arg === "--remote") {
      isRemote = true;
    } else if (arg === "--env" && args[i + 1]) {
      envName = args[++i];
    } else if (arg === "--d1" && args[i + 1]) {
      d1Name = args[++i];
    } else if (arg === "--origin" && args[i + 1]) {
      originOverride = args[++i];
    } else if (arg.startsWith("--")) {
      usage();
    } else {
      rest.push(arg);
    }
  }

  const cmd = rest[0];
  if (!cmd) usage();
  if (isRemote && dbPath) usage();
  if (!isRemote && !dbPath) usage();
  if (!isRemote && (envName || d1Name)) usage();

  let db: D1DatabaseLike;
  let closeDb = () => {};
  let resolvedOrigin: string | null = originOverride ? normalizeOrigin(originOverride) : null;
  let targetLabel: string;

  if (isRemote) {
    const wranglerText = fs.readFileSync(wranglerConfigPath, "utf8");
    const target = resolveWranglerTarget(wranglerText, envName || undefined);
    const databaseName = d1Name || target.databaseName;
    if (!resolvedOrigin && target.origin) {
      resolvedOrigin = target.origin;
    }
    targetLabel = `remote:${databaseName}${envName ? ` (${envName})` : ""}`;
    db = new RemoteD1Database({
      databaseName,
      workerDir,
      envName: envName || undefined,
    });
  } else {
    const sqlite = new SqliteD1Database(dbPath);
    sqlite.applyMigrationFile(migrationPath);
    db = sqlite;
    closeDb = () => sqlite.close();
    targetLabel = `sqlite:${dbPath}`;
  }

  const core = await loadWorkerCore(fs.readFileSync(workerWasmPath));

  try {
    if (cmd === "issue-admin-invite") {
      const res = await issueAdminInvite(db);
      const inviteUrl = resolvedOrigin
        ? `${resolvedOrigin}/#invite=${encodeURIComponent(res.token)}`
        : undefined;
      console.log(
        JSON.stringify(
          {
            target: targetLabel,
            inviteId: res.inviteId,
            expiresAt: res.expiresAt,
            replacedPriorCount: res.replacedPriorCount,
            note: "Copy this single-use token privately; it is NOT stored in plaintext or logs.",
            ...(inviteUrl ? { inviteUrl } : {}),
            token: res.token,
          },
          null,
          2,
        ),
      );
      return;
    }
    if (cmd === "cancel-admin-invite") {
      console.log(
        JSON.stringify({ target: targetLabel, ...(await cancelAdminInvite(db)) }, null, 2),
      );
      return;
    }
    if (cmd === "promote-member") {
      const target = rest[1];
      if (!target) usage();
      const res = await promoteMember(db, core, target);
      console.log(JSON.stringify({ target: targetLabel, ...res }, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (cmd === "demote-admin") {
      const target = rest[1];
      if (!target) usage();
      const res = await demoteAdmin(db, core, target);
      console.log(JSON.stringify({ target: targetLabel, ...res }, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (cmd === "list-accounts") {
      console.log(
        JSON.stringify({ target: targetLabel, accounts: await listAccounts(db) }, null, 2),
      );
      return;
    }
    usage();
  } finally {
    closeDb();
  }
}

main().catch((err) => {
  console.error("Owner CLI error:", err instanceof Error ? err.message : "unknown");
  process.exit(1);
});
