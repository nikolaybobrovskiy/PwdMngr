export interface D1MetaLike {
  readonly changes?: number;
  readonly rows_read?: number;
  readonly rows_written?: number;
  readonly duration?: number;
}

export interface D1ResultLike<T = Record<string, unknown>> {
  readonly results: T[];
  readonly success: boolean;
  readonly meta: D1MetaLike;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike<unknown>>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch<T = unknown>(
    statements: D1PreparedStatementLike[],
  ): Promise<D1ResultLike<T>[]>;
}

/**
 * R5 strict structured log entry:
 * NEVER includes credentials, tokens, passphrases, entry IDs, account IDs, device IDs, or payloads.
 */
export interface PrivacySafeLogEntry {
  readonly ts: string;
  readonly reqId: string;
  readonly route: string;
  readonly method: string;
  readonly status: number;
  readonly code: string;
  readonly durationMs: number;
}

export type LogSink = (entry: PrivacySafeLogEntry) => void;

export interface WorkerEnv {
  readonly DB: D1DatabaseLike;
  readonly ASSETS?: {
    fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
  };
  readonly TICKET_HMAC_KEY: string;
  readonly MIN_SYNC_VERSION?: string;
  readonly ALLOW_TEST_BOOTSTRAP?: string;
  readonly CORS_ORIGIN?: string;
  /** Optional clock injection for deterministic tests. */
  readonly now?: () => Date;
  /** Optional log sink for R5 log hygiene tests. */
  readonly logSink?: LogSink;
}
