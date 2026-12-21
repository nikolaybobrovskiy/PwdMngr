/// <reference lib="webworker" />
import {
  bytesToBase64,
  loadClientCore,
  type ClientCore,
  type ClientState,
  type protocol_OpKind,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import { IdbAccountStore } from "../adapters/idb.ts";
import { deriveArgon2idDisposable } from "../adapters/kdf.ts";
import { VaultRuntime } from "./vaultRuntime.ts";

/**
 * Dedicated Web Worker hosting synchronous ClientCore.wasm + disposable ak0_wasm_kdf.wasm (A1).
 * Keeps all vault key material and plaintext encryption inside the worker isolate.
 */

export type WorkerCommand =
  | {
      readonly type: "init";
      readonly apiBaseUrl: string;
      readonly accountId: string;
      readonly deviceAuthId: string;
      readonly bearerToken: string;
      readonly clientWasmUrl: string;
      readonly kdfWasmUrl: string;
    }
  | { readonly type: "unlock"; readonly password: string; readonly memoryKib?: number }
  | { readonly type: "lock" }
  | { readonly type: "set_online"; readonly online: boolean }
  | { readonly type: "save_entry"; readonly title: string; readonly secret: string }
  | { readonly type: "sync_now" }
  | { readonly type: "list_entries" };

let core: ClientCore | null = null;
let runtime: VaultRuntime | null = null;
let kdfBytes: ArrayBuffer | null = null;
let currentAccountId = "";

function postSnapshot(extra?: Record<string, unknown>): void {
  if (!runtime) return;
  self.postMessage({
    type: "state",
    state: runtime.getState(),
    unlocked: runtime.isUnlockedInMemory(),
    backupCovered: runtime.isBackupCovered(),
    notifications: runtime.notifications.slice(-10),
    ...extra,
  });
}

self.onmessage = async (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  try {
    if (cmd.type === "init") {
      const [coreResp, kdfResp] = await Promise.all([
        fetch(cmd.clientWasmUrl),
        fetch(cmd.kdfWasmUrl),
      ]);
      const [coreBuf, kdfBuf] = await Promise.all([
        coreResp.arrayBuffer(),
        kdfResp.arrayBuffer(),
      ]);
      kdfBytes = kdfBuf;
      core = await loadClientCore(coreBuf);
      currentAccountId = cmd.accountId;

      const store = new IdbAccountStore(cmd.accountId);
      const meta = await store.getMeta();
      const outbox = await store.readOutbox(1000);
      const outboxMaxSeq = outbox.reduce((m, r) => (r.seq > m ? r.seq : m), 0);

      const initialState: ClientState = {
        accountId: cmd.accountId,
        deviceAuthId: cmd.deviceAuthId,
        mode: meta.mode === "Unlocked" ? "Locked" : meta.mode,
        sessionEpoch: 1,
        generation: meta.generation,
        lastSeq: meta.lastSeq,
        latestSavedServerSeq: meta.latestSavedServerSeq,
        passwordVersion: 1,
        clientSyncVersion: 1,
        syncPausedUpdate: false,
        activeSyncOpId: null,
        pendingOp: meta.pendingOp?.ticket ?? null,
        serverCoveredSeq: 0,
        restoreBaselineSeq: 0,
        localExport: null,
        outboxCount: outbox.length,
        outboxMaxSeq,
        nextOpSeq: 1,
      };

      runtime = new VaultRuntime({
        core,
        store,
        apiBaseUrl: cmd.apiBaseUrl,
        bearerToken: cmd.bearerToken,
        initialState,
        initialPendingSignature: meta.pendingOp?.signature ?? null,
        onStateChange: () => postSnapshot(),
        onNotify: () => postSnapshot(),
      });
      postSnapshot({ ready: true });
      return;
    }

    if (!runtime || !core || !kdfBytes) {
      self.postMessage({ type: "error", code: "WORKER_NOT_INITIALIZED" });
      return;
    }

    if (cmd.type === "unlock") {
      const salt = new TextEncoder().encode(currentAccountId.slice(0, 16));
      const kdf = await deriveArgon2idDisposable(kdfBytes, cmd.password, salt, {
        memoryKib: cmd.memoryKib ?? 32768,
        iterations: 2,
        parallelism: 1,
      });
      const kekRes = core.deriveAccountKek(bytesToBase64(kdf.key), currentAccountId);
      kdf.key.fill(0);
      if (!kekRes.ok) {
        self.postMessage({ type: "error", code: "KDF_DERIVE_FAILED" });
        return;
      }
      runtime.unlockWithVaultKey(kekRes.value);
      await runtime.whenIdle();
      postSnapshot({
        kdfMs: Math.round(kdf.durationMs),
        kdfPeakMiB: Math.round((kdf.peakMemoryBytes / (1024 * 1024)) * 10) / 10,
      });
      return;
    }

    if (cmd.type === "lock") {
      runtime.lock();
      await runtime.whenIdle();
      postSnapshot();
      return;
    }

    if (cmd.type === "set_online") {
      runtime.setOnline(cmd.online);
      postSnapshot({ online: cmd.online });
      return;
    }

    if (cmd.type === "save_entry") {
      const idRes = core.generateNewUuid();
      if (!idRes.ok) {
        self.postMessage({ type: "error", code: "UUID_FAILED" });
        return;
      }
      const kind: protocol_OpKind = "UpsertEntry";
      runtime.saveEntry(
        idRes.value,
        kind,
        JSON.stringify({ title: cmd.title, secret: cmd.secret }),
      );
      await runtime.whenIdle();
      const entries = runtime.isUnlockedInMemory() ? await runtime.decryptStoredEntries() : [];
      postSnapshot({ entries });
      return;
    }

    if (cmd.type === "sync_now") {
      runtime.triggerSync();
      await runtime.whenIdle();
      const entries = runtime.isUnlockedInMemory() ? await runtime.decryptStoredEntries() : [];
      postSnapshot({ entries });
      return;
    }

    if (cmd.type === "list_entries") {
      const entries = runtime.isUnlockedInMemory() ? await runtime.decryptStoredEntries() : [];
      postSnapshot({ entries });
    }
  } catch {
    self.postMessage({ type: "error", code: "WORKER_OPERATION_FAILED" });
  }
};
