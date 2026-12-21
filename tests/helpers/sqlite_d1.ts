import fs from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from "../../worker/src/types.ts";

export interface D1Meter {
  queries: number;
  batches: number;
  rowsRead: number;
  rowsWritten: number;
}

class SqlitePreparedStatement implements D1PreparedStatementLike {
  readonly sql: string;
  readonly params: SQLInputValue[];
  private readonly db: SqliteD1Database;

  constructor(db: SqliteD1Database, sql: string, params: SQLInputValue[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...values: unknown[]): D1PreparedStatementLike {
    const converted = values.map((v) =>
      v === undefined ? null : (v as SQLInputValue),
    );
    return new SqlitePreparedStatement(this.db, this.sql, converted);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const res = await this.all<T>();
    return res.results[0] ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    return this.db.execSingle<T>(this);
  }

  async run(): Promise<D1ResultLike<unknown>> {
    return this.db.execSingle(this);
  }
}

/**
 * Node 24 `node:sqlite` implementation of Cloudflare D1's `prepare`/`batch` API
 * with real SQLite transactions and D1-style rows_read / rows_written metering.
 */
export class SqliteD1Database implements D1DatabaseLike {
  readonly raw: DatabaseSync;
  readonly meter: D1Meter = { queries: 0, batches: 0, rowsRead: 0, rowsWritten: 0 };

  constructor(filename = ":memory:") {
    this.raw = new DatabaseSync(filename);
    this.raw.exec("PRAGMA foreign_keys = ON;");
  }

  applyMigrationFile(sqlPath: string): void {
    const ddl = fs.readFileSync(sqlPath, "utf8");
    this.raw.exec(ddl);
  }

  resetMeter(): void {
    this.meter.queries = 0;
    this.meter.batches = 0;
    this.meter.rowsRead = 0;
    this.meter.rowsWritten = 0;
  }

  databaseSizeBytes(): number {
    const pc = (this.raw.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
    const ps = (this.raw.prepare("PRAGMA page_size").get() as { page_size: number }).page_size;
    return pc * ps;
  }

  explainQueryPlan(sql: string, params: SQLInputValue[]): string[] {
    const rows = this.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
      detail: string;
    }>;
    return rows.map((r) => r.detail);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this, query);
  }

  execSingle<T = Record<string, unknown>>(stmt: SqlitePreparedStatement): D1ResultLike<T> {
    const start = performance.now();
    const compiled = this.raw.prepare(stmt.sql);
    const trimmed = stmt.sql.trimStart().toUpperCase();
    const isSelect = trimmed.startsWith("SELECT");

    this.meter.queries += 1;

    if (isSelect) {
      const results = compiled.all(...stmt.params) as T[];
      // Approximate D1 row-read metering:
      // - COUNT(*) reads at least the counted rows (or 1)
      // - Indexed SELECT reads at least max(1, results.length)
      let readEstimate = Math.max(1, results.length);
      if (trimmed.includes("COUNT(*)") && results.length === 1) {
        const firstVal = Object.values(results[0] as Record<string, unknown>)[0];
        if (typeof firstVal === "number") {
          readEstimate = Math.max(1, firstVal);
        }
      }
      this.meter.rowsRead += readEstimate;
      return {
        results,
        success: true,
        meta: {
          changes: 0,
          rows_read: readEstimate,
          rows_written: 0,
          duration: performance.now() - start,
        },
      };
    }

    const info = compiled.run(...stmt.params);
    const changes = Number(info.changes ?? 0);
    // Guarded INSERT ... SELECT / UPDATE / DELETE reads guard rows + source rows
    const readEstimate = trimmed.includes("WHERE EXISTS") || trimmed.includes("FROM RESTORE_STAGED")
      ? Math.max(1, changes) + 1
      : Math.max(1, changes);
    this.meter.rowsRead += readEstimate;
    this.meter.rowsWritten += changes;
    return {
      results: [],
      success: true,
      meta: {
        changes,
        rows_read: readEstimate,
        rows_written: changes,
        duration: performance.now() - start,
      },
    };
  }

  async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]> {
    this.meter.batches += 1;
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const out: D1ResultLike<T>[] = [];
      for (const s of statements) {
        out.push(this.execSingle<T>(s as SqlitePreparedStatement));
      }
      this.raw.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.raw.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  close(): void {
    this.raw.close();
  }
}
