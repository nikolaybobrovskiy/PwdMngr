import type { LogSink, PrivacySafeLogEntry } from "./types.ts";

/**
 * R5 privacy-safe operational logger.
 * Only fixed operational codes and numeric timings are emitted.
 */
export function emitSafeLog(
  sink: LogSink | undefined,
  entry: PrivacySafeLogEntry,
): void {
  const safe: PrivacySafeLogEntry = {
    ts: entry.ts,
    reqId: entry.reqId.slice(0, 16),
    route: entry.route,
    method: entry.method,
    status: entry.status,
    code: entry.code,
    durationMs: Math.round(entry.durationMs * 100) / 100,
  };
  if (sink) {
    sink(safe);
  } else {
    console.log(JSON.stringify(safe));
  }
}

export function makeRequestId(): string {
  const buf = new Uint8Array(6);
  globalThis.crypto.getRandomValues(buf);
  let out = "";
  for (const b of buf) out += b.toString(16).padStart(2, "0");
  return out;
}
