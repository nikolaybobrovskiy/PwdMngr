import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../worker/src/types.ts";

const execFileAsync = promisify(execFile);

export interface WranglerD1Target {
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly origin: string | null;
}

/**
 * Strip line (`//`) and block (`/* ... *\/`) comments outside JSON strings so
 * `wrangler.jsonc` can be parsed safely without third-party dependencies.
 */
export function stripJsoncComments(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < input.length && input[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i += 1;
      i = i < input.length ? i + 2 : input.length;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface WranglerEnvSection {
  readonly name?: string;
  readonly vars?: Record<string, string>;
  readonly d1_databases?: ReadonlyArray<{
    readonly binding?: string;
    readonly database_name?: string;
    readonly database_id?: string;
  }>;
}

interface WranglerConfigShape extends WranglerEnvSection {
  readonly env?: Record<string, WranglerEnvSection>;
}

export function resolveWranglerTarget(
  wranglerJsoncText: string,
  envName?: string,
): WranglerD1Target {
  const parsed = JSON.parse(stripJsoncComments(wranglerJsoncText)) as WranglerConfigShape;
  const section = envName ? parsed.env?.[envName] : parsed;
  if (!section) {
    throw new Error(`Unknown Wrangler environment: ${envName}`);
  }
  const db =
    section.d1_databases?.find((d) => d.binding === "DB") ??
    section.d1_databases?.[0];
  if (!db?.database_name || !db.database_id) {
    throw new Error(
      `No D1 database configured for ${envName ? `env.${envName}` : "production"} in wrangler.jsonc`,
    );
  }
  const corsOrigin = section.vars?.CORS_ORIGIN;
  const trimmedOrigin = typeof corsOrigin === "string" ? corsOrigin.trim().replace(/\/+$/, "") : "";
  const origin = /^https?:\/\/[^/\s]+$/i.test(trimmedOrigin) ? trimmedOrigin : null;

  return {
    workerName: section.name ?? parsed.name ?? "pwdmngr",
    databaseName: db.database_name,
    databaseId: db.database_id,
    origin,
  };
}

export function sqlLiteral(value: unknown): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Non-finite number is not allowed in SQL binding");
    }
    return String(value);
  }
  if (typeof value === "string") {
    if (value.includes("\0")) {
      throw new Error("NUL byte is not allowed in SQL string binding");
    }
    return `'${value.replace(/'/g, "''")}'`;
  }
  throw new Error(`Unsupported SQL binding type: ${typeof value}`);
}

/**
 * Interpolate `?` placeholders outside quotes and comments, rejecting
 * embedded semicolons so statement count strictly matches D1's response array.
 */
export function interpolateSql(query: string, params: readonly unknown[]): string {
  let out = "";
  let paramIndex = 0;
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;

  const trimmed = query.trim().replace(/;+\s*$/, "");
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    const next = trimmed[i + 1];

    if (inLineComment) {
      out += ch;
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      out += ch;
      if (ch === "*" && next === "/") {
        out += "/";
        i += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (inSingle) {
      out += ch;
      if (ch === "'" && next === "'") {
        out += "'";
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      out += ch;
      if (ch === '"' && next === '"') {
        out += '"';
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      inLineComment = true;
      out += "--";
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      out += "/*";
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      out += ch;
      continue;
    }
    if (ch === ";") {
      throw new Error("Prepared statement must contain a single SQL statement");
    }
    if (ch === "?") {
      if (paramIndex >= params.length) {
        throw new Error(
          `SQL placeholder count exceeds bound parameters (${params.length})`,
        );
      }
      out += sqlLiteral(params[paramIndex++]);
      continue;
    }
    out += ch;
  }

  if (inSingle || inDouble || inBlockComment) {
    throw new Error("Unterminated SQL literal or comment");
  }
  if (paramIndex !== params.length) {
    throw new Error(
      `Unused SQL parameters: expected ${paramIndex}, received ${params.length}`,
    );
  }
  if (!out.trim()) {
    throw new Error("SQL statement must not be empty");
  }
  return out;
}

export function parseWranglerD1Json(
  stdout: string,
  expectedCount: number,
): D1ResultLike<unknown>[] {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("Wrangler returned empty output for D1 execute");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new Error(
      `Failed to parse Wrangler D1 JSON output: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error("Unexpected Wrangler D1 JSON output (expected array)");
  }
  if (parsed.length !== expectedCount) {
    throw new Error(
      `Wrangler D1 returned ${parsed.length} result(s) for ${expectedCount} statement(s)`,
    );
  }

  return parsed.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Invalid D1 result item at index ${idx}`);
    }
    const rec = item as {
      success?: unknown;
      results?: unknown;
      meta?: Record<string, unknown>;
    };
    if (rec.success !== true) {
      throw new Error(`Remote D1 statement ${idx} failed`);
    }
    const results = Array.isArray(rec.results) ? rec.results : [];
    const meta = rec.meta && typeof rec.meta === "object" ? rec.meta : {};
    return {
      success: true,
      results,
      meta: {
        changes: typeof meta.changes === "number" ? meta.changes : undefined,
        rows_read: typeof meta.rows_read === "number" ? meta.rows_read : undefined,
        rows_written: typeof meta.rows_written === "number" ? meta.rows_written : undefined,
        duration: typeof meta.duration === "number" ? meta.duration : undefined,
      },
    };
  });
}

export type RemoteD1Executor = (
  sql: string,
  expectedCount: number,
) => Promise<D1ResultLike<unknown>[]>;

export interface RemoteD1Options {
  readonly databaseName: string;
  readonly workerDir: string;
  readonly envName?: string;
  readonly wranglerBin?: string;
  readonly executor?: RemoteD1Executor;
}

class RemoteD1PreparedStatement implements D1PreparedStatementLike {
  private readonly db: RemoteD1Database;
  private readonly query: string;
  private readonly params: readonly unknown[];

  constructor(db: RemoteD1Database, query: string, params: readonly unknown[] = []) {
    this.db = db;
    this.query = query;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new RemoteD1PreparedStatement(this.db, this.query, values);
  }

  renderSql(): string {
    return interpolateSql(this.query, this.params);
  }

  belongsTo(db: RemoteD1Database): boolean {
    return this.db === db;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const res = await this.all<T>();
    return res.results[0] ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const [res] = await this.db.executeStatements([this]);
    return res as D1ResultLike<T>;
  }

  async run(): Promise<D1ResultLike<unknown>> {
    const [res] = await this.db.executeStatements([this]);
    return res;
  }
}

/**
 * D1DatabaseLike backed by `wrangler d1 execute <db> --remote --json --yes --command`.
 * Uses the project-local Wrangler binary directly via execFile (no shell interpolation).
 */
export class RemoteD1Database implements D1DatabaseLike {
  private readonly databaseName: string;
  private readonly workerDir: string;
  private readonly envName?: string;
  private readonly wranglerBin: string;
  private readonly executor?: RemoteD1Executor;

  constructor(opts: RemoteD1Options) {
    this.databaseName = opts.databaseName;
    this.workerDir = opts.workerDir;
    this.envName = opts.envName;
    this.wranglerBin =
      opts.wranglerBin ??
      path.join(opts.workerDir, "node_modules", "wrangler", "bin", "wrangler.js");
    this.executor = opts.executor;
  }

  prepare(query: string): D1PreparedStatementLike {
    return new RemoteD1PreparedStatement(this, query);
  }

  async batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]> {
    if (statements.length === 0) return [];
    const typed: RemoteD1PreparedStatement[] = [];
    for (const stmt of statements) {
      if (!(stmt instanceof RemoteD1PreparedStatement) || !stmt.belongsTo(this)) {
        throw new Error("Foreign statement passed to RemoteD1Database.batch");
      }
      typed.push(stmt);
    }
    const results = await this.executeStatements(typed);
    return results as D1ResultLike<T>[];
  }

  async executeStatements(
    statements: readonly RemoteD1PreparedStatement[],
  ): Promise<D1ResultLike<unknown>[]> {
    if (statements.length === 0) return [];
    const batchSql = statements.map((s) => s.renderSql()).join(";\n") + ";";
    if (this.executor) {
      return this.executor(batchSql, statements.length);
    }
    if (!fs.existsSync(this.wranglerBin)) {
      throw new Error(
        `Project-local Wrangler binary not found at ${this.wranglerBin}. Run npm ci in worker/ first.`,
      );
    }
    const args = [
      this.wranglerBin,
      "d1",
      "execute",
      this.databaseName,
      "--remote",
      "--json",
      "--yes",
      ...(this.envName ? ["--env", this.envName] : []),
      "--command",
      batchSql,
    ];
    try {
      const { stdout } = await execFileAsync(process.execPath, args, {
        cwd: this.workerDir,
        env: {
          ...process.env,
          WRANGLER_HIDE_BANNER: "true",
        },
        maxBuffer: 10 * 1024 * 1024,
      });
      return parseWranglerD1Json(stdout, statements.length);
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || "unknown error").trim();
      throw new Error(`Remote D1 execute failed for ${this.databaseName}: ${detail.slice(0, 400)}`);
    }
  }
}
