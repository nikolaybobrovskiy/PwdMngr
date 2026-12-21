import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

import { loadClientCore } from "../generated/ak0/ClientCore/ClientCore.ts";
import { loadWorkerCore } from "../generated/ak0/WorkerCore/WorkerCore.ts";
import { deriveArgon2idDisposable } from "../web/src/adapters/kdf.ts";
import { createWorkerHandler } from "../worker/src/app.ts";
import type { PrivacySafeLogEntry, WorkerEnv } from "../worker/src/types.ts";
import { SqliteD1Database } from "./helpers/sqlite_d1.ts";

/**
 * A23 Gate 0 Synthetic Capacity & Burst Benchmark:
 * - 10 synthetic accounts, 2,000 entries total (200/account; realistic mix up to 64 KB)
 * - 100 daily changes/member (1,000 push ops across all 10 accounts)
 * - 20 concurrent device reconnects (2 devices per account pulling deltas)
 * - 2 simultaneous staged restores (200 entries each, staged in 50-item batches + activated)
 * - Disposable Argon2id KDF 32 MiB & 64 MiB latency + memory peak
 * - WASM bundle sizes & R5 canary log hygiene
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migrationPath = path.join(root, "worker", "migrations", "0001_init.sql");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);
const workerWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "WorkerCore", "WorkerCore.wasm"),
);
const kdfWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "Kdf", "ak0_wasm_kdf.wasm"),
);

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

function makeSyntheticPlaintext(index: number, canary: string): string {
  // Realistic mix: 85% normal ~500B entries, 10% medium ~4KB notes, 5% max-size 64KB notes
  if (index % 20 === 0) {
    return JSON.stringify({
      title: `Large Note ${index}`,
      canary,
      body: "S".repeat(60_000),
    });
  }
  if (index % 10 === 0) {
    return JSON.stringify({
      title: `Medium Note ${index}`,
      canary,
      body: "M".repeat(3_500),
    });
  }
  return JSON.stringify({
    title: `Synthetic Login ${index}`,
    username: `member_${index}@example.invalid`,
    password: `Pw!${canary}_${index}`,
    url: `https://service-${index}.example.invalid`,
    notes: "Synthetic Gate 0 record — no real data",
  });
}

async function main() {
  const db = new SqliteD1Database(":memory:");
  db.applyMigrationFile(migrationPath);
  const logs: PrivacySafeLogEntry[] = [];
  const reqDurationsMs: number[] = [];

  const clientCore = await loadClientCore(clientWasmBytes);
  const workerCore = await loadWorkerCore(workerWasmBytes);
  const handler = createWorkerHandler(async () => workerCore);

  let clock = new Date("2026-06-15T08:00:00Z");
  const env: WorkerEnv = {
    DB: db,
    TICKET_HMAC_KEY: "a23-synthetic-benchmark-hmac-secret-32-bytes",
    MIN_SYNC_VERSION: "1",
    ALLOW_TEST_BOOTSTRAP: "true",
    now: () => clock,
    logSink: (e) => {
      logs.push(e);
      reqDurationsMs.push(e.durationMs);
    },
  };

  async function api(method: string, pathname: string, token?: string, body?: unknown) {
    const req = new Request(`https://pwdmngr.local${pathname}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const resp = await handler(req, env);
    const data = await resp.json();
    return { status: resp.status, data };
  }

  const CANARY = "A23_CANARY_TOP_SECRET_VALUE_42";

  // 1. Seed 10 synthetic accounts (2 devices each = 20 devices) with 200 entries/account = 2,000 entries
  const accounts: Array<{
    accountId: string;
    tokenA: string;
    tokenB: string;
    vaultKey: string;
    entryIds: string[];
    seqAfterSeed: number;
  }> = [];

  for (let a = 0; a < 10; a++) {
    const devA = (await api("POST", "/api/test/bootstrap", undefined, { deviceLabel: `acct${a}-devA` }))
      .data as { accountId: string; token: string };
    const devB = (
      await api("POST", "/api/test/bootstrap", undefined, {
        accountId: devA.accountId,
        deviceLabel: `acct${a}-devB`,
      })
    ).data as { token: string };
    const vk = clientCore.generateNewVaultKey();
    if (!vk.ok) throw new Error("vk gen failed");

    const entryIds: string[] = [];
    // Push 200 entries in 4 batches of 50
    for (let batchIdx = 0; batchIdx < 4; batchIdx++) {
      const ops = [];
      for (let j = 0; j < 50; j++) {
        const entryNum = batchIdx * 50 + j;
        const entryId = clientCore.generateNewUuid();
        const opId = clientCore.generateNewUuid();
        if (!entryId.ok || !opId.ok) throw new Error("uuid failed");
        entryIds.push(entryId.value);
        const pt = makeSyntheticPlaintext(entryNum, CANARY);
        const sealed = clientCore.sealVaultEntry(
          vk.value,
          devA.accountId,
          1,
          entryId.value,
          "UpsertEntry",
          pt,
        );
        if (!sealed.ok) throw new Error("seal failed");
        ops.push({
          opId: opId.value,
          generation: 1,
          entryId: entryId.value,
          opKind: "UpsertEntry",
          editedAt: "2026-06-15T08:00:00Z",
          envelope: sealed.value,
        });
      }
      const res = await api("POST", "/api/sync/push", devA.token, { ops });
      assert.equal(res.status, 200);
    }

    accounts.push({
      accountId: devA.accountId,
      tokenA: devA.token,
      tokenB: devB.token,
      vaultKey: vk.value,
      entryIds,
      seqAfterSeed: 200,
    });
  }

  const seededDbBytes = db.databaseSizeBytes();

  // Reset meters to measure the simulated DAY workload (100 changes/member + 20 reconnects + 2 restores)
  db.resetMeter();
  reqDurationsMs.length = 0;

  // 2. 100 daily changes/member (1,000 edits across 10 accounts, sent in realistic small 2-op batches = 500 pushes)
  clock = new Date("2026-06-15T12:00:00Z");
  for (const acct of accounts) {
    for (let c = 0; c < 100; c += 2) {
      const ops = [];
      for (let k = 0; k < 2; k++) {
        const idx = (c + k) % acct.entryIds.length;
        const entryId = acct.entryIds[idx];
        const opId = clientCore.generateNewUuid();
        if (!opId.ok) throw new Error("uuid failed");
        const sealed = clientCore.sealVaultEntry(
          acct.vaultKey,
          acct.accountId,
          1,
          entryId,
          "UpsertEntry",
          JSON.stringify({ title: `Updated ${c + k}`, canary: CANARY }),
        );
        if (!sealed.ok) throw new Error("seal failed");
        ops.push({
          opId: opId.value,
          generation: 1,
          entryId,
          opKind: "UpsertEntry",
          editedAt: "2026-06-15T12:00:00Z",
          envelope: sealed.value,
        });
      }
      const res = await api("POST", "/api/sync/push", acct.tokenA, { ops });
      assert.equal(res.status, 200);
    }
  }
  const afterDailyChanges = { ...db.meter };

  // 3. 20 concurrent device reconnects (all 20 devices poll /api/status + pull delta since seq 200)
  await Promise.all(
    accounts.flatMap((acct) => [
      (async () => {
        const st = await api("GET", "/api/status", acct.tokenA);
        assert.equal(st.status, 200);
        const ch = await api(
          "GET",
          `/api/sync/changes?generation=1&afterSeq=${acct.seqAfterSeed}&limit=100`,
          acct.tokenA,
        );
        assert.equal(ch.status, 200);
      })(),
      (async () => {
        const st = await api("GET", "/api/status", acct.tokenB);
        assert.equal(st.status, 200);
        const ch = await api(
          "GET",
          `/api/sync/changes?generation=1&afterSeq=${acct.seqAfterSeed}&limit=100`,
          acct.tokenB,
        );
        assert.equal(ch.status, 200);
      })(),
    ]),
  );
  const afterReconnects = { ...db.meter };

  // 4. 2 simultaneous restores (200 entries each on account 0 and account 1)
  await Promise.all(
    [accounts[0], accounts[1]].map(async (acct) => {
      const tResp = await api("POST", "/api/ops/ticket", acct.tokenA, { opKind: "Restore" });
      assert.equal(tResp.status, 200);
      const { ticket, signature } = tResp.data as {
        ticket: { baseGeneration: number };
        signature: string;
      };
      const targetGen = ticket.baseGeneration + 1;

      for (let i = 0; i < acct.entryIds.length; i += 50) {
        const entries = acct.entryIds.slice(i, i + 50).map((entryId, off) => {
          const sealed = clientCore.sealVaultEntry(
            acct.vaultKey,
            acct.accountId,
            targetGen,
            entryId,
            "UpsertEntry",
            makeSyntheticPlaintext(i + off, CANARY),
          );
          if (!sealed.ok) throw new Error("seal failed");
          return {
            entryId,
            opKind: "UpsertEntry",
            isDeleted: false,
            editedAt: "2026-06-15T12:00:00Z",
            envelope: sealed.value,
          };
        });
        const stg = await api("POST", "/api/restore/stage", acct.tokenA, {
          ticket,
          signature,
          entries,
        });
        assert.equal(stg.status, 200);
      }

      const act = await api("POST", "/api/restore/activate", acct.tokenA, {
        ticket,
        signature,
        expectedCount: acct.entryIds.length,
      });
      assert.equal(act.status, 200);
      assert.equal((act.data as { outcome: string }).outcome, "Committed");
    }),
  );

  const finalDbBytes = db.databaseSizeBytes();
  const sortedDurations = [...reqDurationsMs].sort((a, b) => a - b);

  // 5. Measure disposable Argon2id KDF (32 MiB & 64 MiB)
  const salt = new TextEncoder().encode("0123456789abcdef");
  const kdf32 = await deriveArgon2idDisposable(kdfWasmBytes, "SyntheticЁMaster#2026!", salt, {
    memoryKib: 32768,
    iterations: 3,
    parallelism: 1,
  });
  const kdf64 = await deriveArgon2idDisposable(kdfWasmBytes, "SyntheticЁMaster#2026!", salt, {
    memoryKib: 65536,
    iterations: 3,
    parallelism: 1,
  });

  // 6. R5 Log Canary Audit across ALL benchmark requests
  const logDump = JSON.stringify(logs);
  assert.ok(!logDump.includes(CANARY), "R5 FAIL: Canary secret leaked into logs!");
  for (const acct of accounts) {
    assert.ok(!logDump.includes(acct.accountId), "R5 FAIL: accountId leaked into logs!");
    assert.ok(!logDump.includes(acct.tokenA), "R5 FAIL: bearer token leaked into logs!");
  }

  const report = {
    workload: {
      accounts: 10,
      entriesTotal: 2000,
      dailyChangesTotal: 1000,
      concurrentReconnects: 20,
      simultaneousRestores: 2,
      httpRequestsExecuted: reqDurationsMs.length,
    },
    d1FreeTierComparison: {
      storageSeededMiB: Number((seededDbBytes / (1024 * 1024)).toFixed(2)),
      storageFinalMiB: Number((finalDbBytes / (1024 * 1024)).toFixed(2)),
      freeTierStorageLimitMiB: 5120,
      rowsReadDailyChanges: afterDailyChanges.rowsRead,
      rowsReadAfter20Reconnects: afterReconnects.rowsRead,
      rowsReadTotalWith2Restores: db.meter.rowsRead,
      freeTierRowsReadPerDay: 5_000_000,
      rowsReadUtilizationPct: Number(((db.meter.rowsRead / 5_000_000) * 100).toFixed(3)),
      rowsWrittenDailyChanges: afterDailyChanges.rowsWritten,
      rowsWrittenTotalWith2Restores: db.meter.rowsWritten,
      freeTierRowsWrittenPerDay: 100_000,
      rowsWrittenUtilizationPct: Number(((db.meter.rowsWritten / 100_000) * 100).toFixed(2)),
    },
    workerLatencyMs: {
      p50: Number(percentile(sortedDurations, 50).toFixed(2)),
      p95: Number(percentile(sortedDurations, 95).toFixed(2)),
      p99: Number(percentile(sortedDurations, 99).toFixed(2)),
      max: Number(sortedDurations[sortedDurations.length - 1].toFixed(2)),
    },
    wasmSizesBytes: {
      clientCoreRaw: clientWasmBytes.length,
      clientCoreGzip: zlib.gzipSync(clientWasmBytes).length,
      workerCoreRaw: workerWasmBytes.length,
      workerCoreGzip: zlib.gzipSync(workerWasmBytes).length,
      kdfRaw: kdfWasmBytes.length,
      kdfGzip: zlib.gzipSync(kdfWasmBytes).length,
    },
    disposableArgon2id: {
      m32MiB_t3_ms: Number(kdf32.durationMs.toFixed(1)),
      m32MiB_peakMiB: Number((kdf32.peakMemoryBytes / (1024 * 1024)).toFixed(2)),
      m64MiB_t3_ms: Number(kdf64.durationMs.toFixed(1)),
      m64MiB_peakMiB: Number((kdf64.peakMemoryBytes / (1024 * 1024)).toFixed(2)),
    },
    r5LogHygiene: {
      capturedLogLines: logs.length,
      canaryLeaks: 0,
    },
  };

  console.log(JSON.stringify(report, null, 2));
  db.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
