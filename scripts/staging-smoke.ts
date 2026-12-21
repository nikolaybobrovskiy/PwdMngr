import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  bytesToBase64,
  loadClientCore,
  type ClientState,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { InMemoryAccountStore } from "../web/src/adapters/idb.ts";
import { VaultRuntime } from "../web/src/worker/vaultRuntime.ts";

/**
 * End-to-end Gate 0 / Gate 2 synthetic staging smoke test against a live Cloudflare Worker + D1
 * (either `wrangler dev --env staging --local` or deployed `https://pwdmngr-staging.<subdomain>.workers.dev`).
 *
 * Uses strictly synthetic fictional data and deletes its temporary test account at the end.
 */

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const clientWasmBytes = fs.readFileSync(
  path.join(root, "generated", "ak0", "ClientCore", "ClientCore.wasm"),
);

async function main(): Promise<void> {
  const rawUrl = process.argv[2];
  if (!rawUrl) {
    console.error("Usage: node scripts/staging-smoke.mjs <base-url>");
    process.exit(1);
  }
  const baseUrl = rawUrl.replace(/\/+$/, "");
  const core = await loadClientCore(clientWasmBytes);

  // 1. Verify PWA shell, security headers, manifest, and Service Worker precache
  const [homeResp, manifestResp, swResp, healthResp] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(`${baseUrl}/manifest.webmanifest`),
    fetch(`${baseUrl}/sw.js`),
    fetch(`${baseUrl}/api/health`),
  ]);

  assert.equal(homeResp.status, 200, "GET / must return 200");
  const homeHtml = await homeResp.text();
  assert.ok(homeHtml.includes("manifest.webmanifest"), "index.html links manifest.webmanifest");
  const securityHeaders = {
    xContentTypeOptions: homeResp.headers.get("x-content-type-options"),
    referrerPolicy: homeResp.headers.get("referrer-policy"),
    xFrameOptions: homeResp.headers.get("x-frame-options"),
    cspPresent: Boolean(homeResp.headers.get("content-security-policy")),
  };

  assert.equal(manifestResp.status, 200, "GET /manifest.webmanifest must return 200");
  const manifest = (await manifestResp.json()) as {
    display?: string;
    icons?: Array<{ sizes?: string; src?: string }>;
  };
  assert.equal(manifest.display, "standalone");
  assert.ok(manifest.icons?.some((i) => i.sizes === "192x192"), "192x192 icon present");
  assert.ok(manifest.icons?.some((i) => i.sizes === "512x512"), "512x512 icon present");

  assert.equal(swResp.status, 200, "GET /sw.js must return 200");
  const swText = await swResp.text();
  assert.ok(swText.includes("ClientCore-"), "sw.js precaches ClientCore WASM");
  assert.ok(swText.includes("ak0_wasm_kdf-"), "sw.js precaches disposable KDF WASM");
  assert.ok(swText.includes("ocrWorker-"), "sw.js precaches offline OCR worker");

  assert.equal(healthResp.status, 200, "GET /api/health must return 200");
  const health = (await healthResp.json()) as {
    ok: boolean;
    wasmSha256: string;
    allowTestBootstrap: boolean;
  };
  assert.equal(health.ok, true);
  assert.equal(health.allowTestBootstrap, true, "staging must expose allowTestBootstrap=true");
  assert.ok(typeof health.wasmSha256 === "string" && health.wasmSha256.length === 64);

  // 2. Two-device synthetic sync + interrupted restore (A17/A22) + confirmed restore (gen 1 -> gen 2)
  const bootA = (await (
    await fetch(`${baseUrl}/api/test/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceLabel: "staging-smoke-A" }),
    })
  ).json()) as { accountId: string; deviceAuthId: string; token: string };
  assert.ok(bootA.accountId && bootA.token, "Device A bootstrap succeeded");

  let createdAccountId: string | null = bootA.accountId;
  try {
    const bootB = (await (
      await fetch(`${baseUrl}/api/test/bootstrap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accountId: bootA.accountId, deviceLabel: "staging-smoke-B" }),
      })
    ).json()) as { accountId: string; deviceAuthId: string; token: string };

    const vkRes = core.generateNewVaultKey();
    assert.equal(vkRes.ok, true);
    if (!vkRes.ok) throw new Error("vk");
    const vaultKeyB64 = vkRes.value;

    const mkState = (deviceAuthId: string): ClientState => ({
      accountId: bootA.accountId,
      deviceAuthId,
      mode: "Locked",
      sessionEpoch: 1,
      generation: 1,
      lastSeq: 0,
      latestSavedServerSeq: 0,
      passwordVersion: 1,
      clientSyncVersion: 1,
      syncPausedUpdate: false,
      activeSyncOpId: null,
      pendingOp: null,
      serverCoveredSeq: 0,
      restoreBaselineSeq: 0,
      localExport: null,
      outboxCount: 0,
      outboxMaxSeq: 0,
      nextOpSeq: 1,
    });

    const storeA = new InMemoryAccountStore();
    const storeB = new InMemoryAccountStore();
    const rtA = new VaultRuntime({
      core,
      store: storeA,
      apiBaseUrl: baseUrl,
      bearerToken: bootA.token,
      initialState: mkState(bootA.deviceAuthId),
    });
    const rtB = new VaultRuntime({
      core,
      store: storeB,
      apiBaseUrl: baseUrl,
      bearerToken: bootB.token,
      initialState: mkState(bootB.deviceAuthId),
    });
    rtA.unlockWithVaultKey(vaultKeyB64);
    rtB.unlockWithVaultKey(vaultKeyB64);

    // Offline save on Device A -> reconnect -> push to real D1 -> pull on Device B
    const entryIdRes = core.generateNewUuid();
    assert.equal(entryIdRes.ok, true);
    if (!entryIdRes.ok) throw new Error("uuid");
    rtA.setOnline(false);
    rtA.saveEntry(
      entryIdRes.value,
      "UpsertEntry",
      JSON.stringify({
        schemaVersion: 1,
        entryType: "SimpleNote",
        title: "Staging D1 Smoke Note",
        favorite: true,
        simpleNote: { body: "Synthetic sync via real Cloudflare workerd + D1" },
      }),
    );
    await rtA.whenIdle();
    assert.equal((await storeA.readOutbox(10)).length, 1);

    rtA.setOnline(true);
    rtA.triggerSyncNow();
    await rtA.whenIdle();
    assert.equal((await storeA.readOutbox(10)).length, 0, "Outbox drained to real D1");

    rtB.triggerSyncNow();
    await rtB.whenIdle();
    const decB = await rtB.decryptStoredEntries();
    assert.equal(decB.length, 1);
    assert.ok(decB[0].plaintextJson.includes("Staging D1 Smoke Note"));

    // Interrupted restore BEFORE activate -> A17 RestoreReadOnly -> reconnect resolves A22 Cancelled!
    const restoredEntryId = core.generateNewUuid();
    if (!restoredEntryId.ok) throw new Error("uuid2");
    await rtA.runStagedRestore(
      [
        {
          entryId: restoredEntryId.value,
          opKind: "UpsertEntry",
          plaintextJson: JSON.stringify({
            schemaVersion: 1,
            entryType: "SimpleNote",
            title: "Restored Gen 2 Entry",
            favorite: false,
            simpleNote: { body: "Replaced vault content" },
          }),
          editedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        },
      ],
      { dropBeforeActivate: true },
    );
    assert.equal(rtA.getState().mode, "RestoreReadOnly", "A17 read-only entered on dropped activate");
    rtA.triggerSyncNow();
    await rtA.whenIdle();
    assert.equal(rtA.getState().mode, "Unlocked", "A22 auto-cancelled uncommitted restore");
    assert.equal(rtA.getState().generation, 1, "Live generation 1 preserved on cancelled restore");

    // Full confirmed restore -> generation 2 -> Device B wipes gen 1 and pulls gen 2!
    await rtA.runStagedRestore([
      {
        entryId: restoredEntryId.value,
        opKind: "UpsertEntry",
        plaintextJson: JSON.stringify({
          schemaVersion: 1,
          entryType: "SimpleNote",
          title: "Restored Gen 2 Entry",
          favorite: false,
          simpleNote: { body: "Replaced vault content" },
        }),
        editedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      },
    ]);
    assert.equal(rtA.getState().generation, 2);
    rtB.triggerSyncNow();
    await rtB.whenIdle();
    assert.equal(rtB.getState().generation, 2);
    const decB2 = await rtB.decryptStoredEntries();
    assert.equal(decB2.length, 1);
    assert.ok(decB2[0].plaintextJson.includes("Restored Gen 2 Entry"));

    // Confirm raw bytesToBase64 helper import used cleanly
    assert.equal(bytesToBase64(new Uint8Array([1, 2, 3])).length > 0, true);

    console.log(
      JSON.stringify(
        {
          ok: true,
          target: baseUrl,
          workerWasmSha256: health.wasmSha256.slice(0, 12),
          securityHeaders,
          swPrecacheVerified: true,
          twoDeviceSyncVerified: true,
          a17A22InterruptedRestoreVerified: true,
          gen2ConfirmedRestoreVerified: true,
        },
        null,
        2,
      ),
    );
  } finally {
    if (createdAccountId) {
      await fetch(`${baseUrl}/api/test/admin-action`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "delete_account", accountId: createdAccountId }),
      }).catch(() => undefined);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
