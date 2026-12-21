import "./styles.css";
import clientWasmUrl from "../../generated/ak0/ClientCore/ClientCore.wasm?url";
import kdfWasmUrl from "../../generated/ak0/Kdf/ak0_wasm_kdf.wasm?url";
import { tryAcquireExclusiveUnlockLock, type ExclusiveLockHandle } from "./adapters/tabLock.ts";
import type { WorkerCommand } from "./worker/vaultWorker.ts";

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => undefined);
}

const rootEl = document.getElementById("app")!;
const worker = new Worker(new URL("./worker/vaultWorker.ts", import.meta.url), {
  type: "module",
});

let lockHandle: ExclusiveLockHandle | null = null;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: { className?: string; text?: string; type?: string; placeholder?: string; value?: string },
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs?.className) node.className = attrs.className;
  if (attrs?.text !== undefined) node.textContent = attrs.text;
  if (attrs?.type && "type" in node) (node as HTMLInputElement).type = attrs.type;
  if (attrs?.placeholder && "placeholder" in node) (node as HTMLInputElement).placeholder = attrs.placeholder;
  if (attrs?.value !== undefined && "value" in node) (node as HTMLInputElement).value = attrs.value;
  return node;
}

const header = el("section", { className: "card" });
const h1 = el("h1", { text: "PwdMngr — Gate 0 Synthetic Vault Proof" });
const statusLine = el("p", { className: "muted", text: "Not connected. Synthetic test data only." });
const lockBanner = el("p", { className: "banner-warn", text: "" });
header.append(h1, statusLine, lockBanner);

// Bootstrap / Connect card
const connectCard = el("section", { className: "card" });
const apiInput = el("input", { value: "http://127.0.0.1:8787", placeholder: "Worker API URL" });
const passInput = el("input", {
  type: "password",
  value: "SyntheticЁMaster#2026!",
  placeholder: "Synthetic test passphrase",
});
const connectRow = el("div", { className: "row" });
const bootstrapBtn = el("button", { className: "primary", text: "Bootstrap Synthetic Account" });
const unlockBtn = el("button", { text: "Unlock (Disposable Argon2id)" });
const lockBtn = el("button", { text: "Lock Vault" });
const offlineToggle = el("button", { text: "Toggle Offline (Currently Online)" });
const syncBtn = el("button", { text: "Sync Now" });
connectRow.append(bootstrapBtn, unlockBtn, lockBtn, offlineToggle, syncBtn);
connectCard.append(apiInput, passInput, connectRow);

// Entry creation card
const entryCard = el("section", { className: "card" });
const titleInput = el("input", { placeholder: "Synthetic entry title (e.g. Demo Bank Ёлка)" });
const secretInput = el("input", { type: "password", placeholder: "Synthetic secret value" });
const saveBtn = el("button", { className: "primary", text: "Encrypt & Save Locally" });
const entryList = el("ul", { className: "list" });
entryCard.append(titleInput, secretInput, saveBtn, entryList);

rootEl.append(header, connectCard, entryCard);

let isOnline = true;

function send(cmd: WorkerCommand): void {
  worker.postMessage(cmd);
}

// B12/R7: immediately lock/hide on tab backgrounding in Gate 0 harness
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && lockHandle?.acquired) {
    send({ type: "lock" });
    lockHandle.release();
    lockHandle = null;
  }
});

bootstrapBtn.addEventListener("click", async () => {
  const apiBaseUrl = apiInput.value.trim().replace(/\/+$/, "");
  const resp = await fetch(`${apiBaseUrl}/api/test/bootstrap`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceLabel: "gate0-browser" }),
  });
  if (!resp.ok) {
    statusLine.textContent = `Bootstrap failed (${resp.status})`;
    return;
  }
  const data = (await resp.json()) as { accountId: string; deviceAuthId: string; token: string };
  send({
    type: "init",
    apiBaseUrl,
    accountId: data.accountId,
    deviceAuthId: data.deviceAuthId,
    bearerToken: data.token,
    clientWasmUrl,
    kdfWasmUrl,
  });
});

unlockBtn.addEventListener("click", async () => {
  lockBanner.textContent = "";
  const handle = await tryAcquireExclusiveUnlockLock();
  if (!handle.acquired) {
    // A11: second tab stays locked; ask user to lock or close first tab
    lockBanner.textContent =
      "Another tab or window already holds the unlocked vault. Lock or close it first.";
    return;
  }
  lockHandle = handle;
  send({ type: "unlock", password: passInput.value, memoryKib: 32768 });
});

lockBtn.addEventListener("click", () => {
  send({ type: "lock" });
  lockHandle?.release();
  lockHandle = null;
});

offlineToggle.addEventListener("click", () => {
  isOnline = !isOnline;
  offlineToggle.textContent = isOnline
    ? "Toggle Offline (Currently Online)"
    : "Toggle Online (Currently Offline)";
  send({ type: "set_online", online: isOnline });
});

syncBtn.addEventListener("click", () => send({ type: "sync_now" }));

saveBtn.addEventListener("click", () => {
  if (!titleInput.value.trim()) return;
  send({ type: "save_entry", title: titleInput.value.trim(), secret: secretInput.value });
  titleInput.value = "";
  secretInput.value = "";
});

worker.onmessage = (event: MessageEvent) => {
  const msg = event.data as {
    type: string;
    state?: { mode: string; generation: number; lastSeq: number; outboxCount: number };
    unlocked?: boolean;
    backupCovered?: boolean;
    kdfMs?: number;
    kdfPeakMiB?: number;
    entries?: Array<{ entryId: string; changeSeq: number; plaintextJson: string }>;
    code?: string;
  };
  if (msg.type === "error") {
    lockBanner.textContent = `Worker error: ${msg.code ?? "UNKNOWN"}`;
    return;
  }
  if (msg.type === "state" && msg.state) {
    const kdfInfo =
      msg.kdfMs !== undefined ? ` | Argon2id: ${msg.kdfMs}ms (${msg.kdfPeakMiB} MiB peak)` : "";
    statusLine.textContent = `Mode: ${msg.state.mode} | Gen: ${msg.state.generation} | Seq: ${msg.state.lastSeq} | Outbox: ${msg.state.outboxCount} | Backup covered: ${msg.backupCovered ? "yes" : "no"}${kdfInfo}`;
    if (msg.entries) {
      entryList.replaceChildren();
      for (const item of msg.entries) {
        const parsed = JSON.parse(item.plaintextJson) as { title?: string };
        const li = el("li", {
          text: `${parsed.title ?? "(untitled)"} — seq ${item.changeSeq}`,
        });
        entryList.append(li);
      }
    }
  }
};
