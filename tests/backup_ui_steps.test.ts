import assert from "node:assert/strict";
import test, { mock } from "node:test";
import { renderBackupRestorePanel, renderDiagnosticsPanel } from "../web/src/ui/backupPanels.ts";
import { I18nController } from "../web/src/i18n/messages.ts";

// Synthetic fake DOM only: no browser, network or real vault data.
class FakeNode {
  tagName: string; type = ""; placeholder = ""; value = ""; className = ""; textContent = ""; hidden = false;
  checked = false; disabled = false; accept = ""; href = ""; download = ""; autocomplete = "";
  dataset: Record<string, string> = {}; attrs: Record<string, string> = {};
  children: FakeNode[] = []; parent: FakeNode | null = null; files: any[] = [];
  listeners: Record<string, ((e?: any) => void)[]> = {};
  constructor(tag: string) { this.tagName = tag; }
  append(...nodes: any[]) { for (const n of nodes) { if (typeof n === "string") continue; n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes: any[]) { this.children = []; this.append(...nodes); }
  addEventListener(name: string, fn: (e?: any) => void) { (this.listeners[name] ??= []).push(fn); }
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  removeAttribute(name: string) { delete this.attrs[name]; }
  focus() {}
  click() { if (this.tagName === "a") { downloads.push(this.download); return; } if (!this.disabled) for (const fn of this.listeners.click ?? []) fn({}); }
  fire(name: string) { for (const fn of this.listeners[name] ?? []) fn({}); }
}
const downloads: string[] = [];
(globalThis as any).document = { createElement: (tag: string) => new FakeNode(tag) };
(URL as any).createObjectURL = () => "blob:synthetic";
(URL as any).revokeObjectURL = () => {};

const ru = new I18nController({ getDeviceLang: () => "ru" });
const en = new I18nController({ getDeviceLang: () => "en" });
const META = { firstSavedAt: null, lastConfirmedBackupAt: null, lastConfirmedBackupCreatedAt: null, lastRestoreAt: null, lastRestoreSourceCreatedAt: null, snoozedUntil: null, localConfirmedExport: null };
const BACKUP = { formatVersion: 1, encrypted: true, createdAt: "2026-01-01T00:00:00Z", entryCount: 7, bankCount: 2, archivedBankCount: 1 } as any;

function all(n: FakeNode): FakeNode[] { return [n, ...n.children.flatMap(all)]; }
function visible(n: FakeNode): boolean { for (let c: FakeNode | null = n; c; c = c.parent) if (c.hidden) return false; return true; }

function setup(over: any = {}, i18n = ru) {
  const calls: { name: string; args: any[] }[] = [];
  const rec = (name: string) => (...args: any[]) => { calls.push({ name, args }); };
  const handle = renderBackupRestorePanel({
    i18n, backupMeta: META as any, hasPendingExportConfirm: false, canRestoreOnline: true,
    canExportWithDeviceAuth: true,
    onCheckBackupPassword: rec("check"), onExportEncrypted: rec("enc"), onExportPlaintext: rec("plain"),
    onExportEncryptedWithDeviceAuth: rec("encDA"), onExportPlaintextWithDeviceAuth: rec("plainDA"),
    onConfirmSaved: rec("confirm"), onInspectBackup: rec("inspect"), onValidateBackup: rec("validate"),
    onRestoreOnline: rec("restore"), onReconfirmRestore: rec("reconfirm"), onCancelRestore: rec("cancelRestore"),
    onClose: rec("close"), ...over,
  });
  const root = handle.element as unknown as FakeNode;
  const q = (key: string) => all(root).find(n => n.dataset.bk === key)!;
  const vis = (key: string) => { const n = all(root).find(x => x.dataset.bk === key); return !!n && visible(n); };
  const text = () => all(root).filter(visible).map(n => n.textContent).join("\n");
  const names = () => calls.map(c => c.name);
  return { handle, root, q, vis, text, calls, names };
}
test("B23/B24 separate entry points, one non-destructive file verification gate", () => {
  const p = setup();
  assert.ok(p.vis("open-verify") && p.vis("open-restore"));
  p.q("open-restore").click();
  assert.ok(p.vis("file") && !p.vis("restore-submit") && !p.vis("meta"));
  assert.equal(p.q("file-caption").textContent, "Выбрать файл");
  const english = setup({}, en);
  english.q("open-verify").click();
  assert.equal(english.q("file-caption").textContent, "Choose file");
  assert.deepEqual(p.names(), []);
  p.q("verify-back").click();
  assert.ok(p.vis("meta") && p.vis("open-verify"));
});
async function pickFile(p: ReturnType<typeof setup>, body = "synthetic-file") {
  const f = p.q("file"); f.files = [{ text: async () => body }]; f.fire("change"); await Promise.resolve(); await Promise.resolve();
}
async function validated(p: ReturnType<typeof setup>, backup = BACKUP) {
  p.q("open-verify").click(); await pickFile(p);
  p.handle.showHeaderInfo({ kind: "Encrypted" } as any);
  p.q("decrypt-pw").value = "old-file-pw"; p.q("verify").click();
  p.handle.showValidationResult({ ok: true, backup });
}

test("every create starts with the format choice, including startCreate and retry", () => {
  const p = setup();
  assert.equal(p.root.dataset.step, "home");
  p.q("create").click();
  assert.equal(p.root.dataset.step, "format");
  assert.ok(p.vis("format-encrypted") && p.vis("format-plaintext"));
  assert.equal(p.vis("master-pw"), false, "no password before choosing a format");
  const s = setup({ startCreate: true });
  assert.equal(s.root.dataset.step, "format");
  p.q("format-plaintext").click(); p.q("details-back").click();
  assert.equal(p.root.dataset.step, "format");
});

test("encrypted export needs fresh check and double file password; plaintext warning has no checkbox", () => {
  const p = setup();
  p.q("create").click(); p.q("format-encrypted").click();
  assert.equal(p.root.dataset.step, "details");
  assert.ok(p.vis("file-pw") && p.vis("file-pw2") && p.vis("master-pw"));
  p.q("file-pw").value = "Synthetic-pass-123"; p.q("file-pw").fire("input");
  p.q("file-pw2").value = "Synthetic-pass-12"; p.q("file-pw2").fire("input");
  p.q("master-pw").value = "m"; p.q("submit-master").click();
  assert.equal(p.names().includes("enc"), false, "mismatch blocks");
  p.q("file-pw2").value = "Synthetic-pass-123"; p.q("file-pw2").fire("input");
  p.q("master-pw").value = ""; p.q("submit-master").click();
  assert.equal(p.names().includes("enc"), false, "empty master blocks");
  p.q("master-pw").value = "m"; p.q("submit-master").click();
  assert.deepEqual(p.calls.find(c => c.name === "enc")!.args, ["m", "Synthetic-pass-123", "Synthetic-pass-123"]);
  assert.equal(p.root.dataset.step, "exporting");

  const d = setup();
  d.q("create").click(); d.q("format-plaintext").click();
  assert.ok(d.vis("plain-warning") && /без шифрования/.test(d.q("plain-warning").textContent));
  assert.equal(all(d.root).filter(n => n.type === "checkbox" && visible(n)).length, 0);
  assert.equal(d.vis("file-pw"), false);
  d.q("submit-device").click();
  assert.deepEqual(d.calls.find(c => c.name === "plainDA")!.args, [true]);
});

test("download is not confirmation; confirmation is a separate action with retry and no second download", () => {
  const p = setup();
  assert.equal(p.vis("confirm-yes"), false, "no confirmation before download");
  p.q("create").click(); p.q("format-plaintext").click(); p.q("master-pw").value = "m"; p.q("submit-master").click();
  assert.equal(p.vis("confirm-yes"), false);
  const before = downloads.length;
  p.handle.showExportedFile({ ok: true, encrypted: false, fileJson: "{}", createdAt: "2026-02-03T00:00:00Z" });
  assert.equal(downloads.length, before + 1);
  assert.equal(p.q("master-pw").value, "");
  assert.equal(p.root.dataset.step, "saved");
  assert.ok(p.vis("confirm-yes") && p.vis("confirm-no"));
  assert.equal(p.names().includes("confirm"), false, "download alone never confirms");
  p.q("confirm-yes").click();
  assert.equal(p.names().filter(n => n === "confirm").length, 1);
  assert.equal(p.q("confirm-yes").disabled, true);
  p.handle.showConfirmationResult({ ok: false, code: "idb_write_failed" });
  assert.ok(p.vis("confirm-retry"));
  p.handle.showConfirmationResult({ ok: true }); // ambiguous: stale/no pending request and no meta
  assert.ok(!/подтверждено/i.test(p.q("confirm-status").textContent) || p.vis("confirm-retry"));
  p.q("confirm-retry").click();
  assert.equal(p.names().filter(n => n === "confirm").length, 2);
  p.handle.showConfirmationResult({ ok: true }); // ok without meta is not success
  assert.ok(p.vis("confirm-retry"), "ambiguous save is not success");
  p.q("confirm-retry").click();
  p.handle.showConfirmationResult({ ok: true, meta: { ...META, lastConfirmedBackupAt: "2026-02-03T10:00:00Z" } as any });
  assert.equal(p.vis("confirm-retry"), false);
  assert.equal(downloads.length, before + 1, "no second download");
  assert.ok(p.text().includes(ru.formatDate("2026-02-03T10:00:00Z")));
});

test("not sure keeps previous date and re-create starts with format", () => {
  const p = setup({ hasPendingExportConfirm: true });
  assert.ok(p.vis("confirm-yes"), "pending earlier download may still be answered");
  p.q("confirm-no").click();
  assert.equal(p.names().includes("confirm"), false);
  p.q("create").click();
  assert.equal(p.root.dataset.step, "format");
});

test("export cancel ignores late file and blocks overlapping export until it settles", () => {
  const p = setup();
  p.q("create").click(); p.q("format-plaintext").click(); p.q("master-pw").value = "m"; p.q("submit-master").click();
  p.q("export-cancel").click();
  assert.equal(p.root.dataset.step, "details");
  p.q("master-pw").value = "m"; p.q("submit-master").click();
  assert.equal(p.names().filter(n => n === "plain").length, 1, "no overlapping request");
  const before = downloads.length;
  p.handle.showExportedFile({ ok: true, encrypted: false, fileJson: "{}" });
  assert.equal(downloads.length, before, "cancelled result never downloads");
  p.q("master-pw").value = "m"; p.q("submit-master").click();
  assert.equal(p.names().filter(n => n === "plain").length, 2);
});

test("export failure keeps the step and allows a retry", () => {
  const p = setup();
  p.q("create").click(); p.q("format-encrypted").click();
  p.q("file-pw").value = p.q("file-pw2").value = "Synthetic-pass-123"; p.q("file-pw2").fire("input");
  p.q("master-pw").value = "wrong"; p.q("submit-master").click();
  p.handle.showExportedFile({ ok: false, code: "fresh_auth_failed" });
  assert.equal(p.root.dataset.step, "details");
  assert.ok(p.vis("export-error"));
  assert.equal(p.q("master-pw").value, "");
});

test("slow export shows a delay notice", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const p = setup();
    p.q("create").click(); p.q("format-plaintext").click(); p.q("master-pw").value = "m"; p.q("submit-master").click();
    assert.equal(p.vis("export-slow"), false);
    mock.timers.tick(20_000);
    assert.ok(p.vis("export-slow"));
    p.handle.dispose();
  } finally { mock.timers.reset(); }
});

test("offline check is read-only and reveals nothing before success", async () => {
  const p = setup();
  p.q("open-verify").click(); await pickFile(p);
  assert.equal(p.names().includes("inspect"), true);
  p.handle.showHeaderInfo({ kind: "Encrypted" } as any);
  p.q("decrypt-pw").value = "bad"; p.q("verify").click();
  p.handle.showValidationResult({ ok: false, code: "wrong_backup_password" });
  assert.equal(p.text().includes("7"), false);
  assert.equal(p.vis("to-restore"), false);
  p.q("verify").click();
  p.handle.showValidationResult({ ok: true, backup: BACKUP });
  assert.ok(p.vis("verify-summary"));
  assert.equal(p.names().includes("restore"), false, "verification never restores");
  assert.equal(p.names().includes("confirm"), false, "verification is not a save confirmation");
});

test("restore compares counts, warns, needs unchecked ack and master password, online only", async () => {
  const p = setup({ entryCount: 12, bankCount: 3, draftCount: 2, pendingCount: 4 });
  await validated(p);
  p.q("to-restore").click();
  assert.equal(p.root.dataset.step, "restore");
  const cmp = p.q("restore-compare").textContent;
  assert.ok(cmp.includes("12") && cmp.includes("7") && cmp.includes("3") && cmp.includes("2"));
  assert.ok(/черновик/i.test(p.text()) && /неотправлен/i.test(p.text()));
  assert.equal(p.q("restore-ack").checked, false);
  assert.equal(p.q("restore-submit").disabled, true);
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  assert.equal(p.q("restore-submit").disabled, true);
  p.q("restore-master-pw").value = "m"; p.q("restore-master-pw").fire("input");
  assert.equal(p.q("restore-submit").disabled, false);
  p.handle.setCanRestoreOnline(false);
  assert.equal(p.q("restore-submit").disabled, true);
  assert.ok(p.vis("restore-offline"));
  p.handle.setCanRestoreOnline(true);
  assert.equal(p.q("restore-ack").checked, false, "reconnect resets consent");
  assert.equal(p.q("restore-master-pw").value, "");
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  p.q("restore-master-pw").value = "m"; p.q("restore-master-pw").fire("input");
  p.q("restore-submit").click();
  assert.deepEqual(p.calls.find(c => c.name === "restore")!.args, [BACKUP, true, "m"]);
});

test("A18 revision change resets consent before restore anyway; cancel calls onCancelRestore", async () => {
  const p = setup();
  await validated(p); p.q("to-restore").click();
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  p.q("restore-master-pw").value = "m"; p.q("restore-master-pw").fire("input");
  p.q("restore-submit").click();
  p.handle.showRestoreResult({ outcome: "RevisionChanged", currentContentRevision: 9 } as any);
  assert.ok(p.vis("a18"));
  assert.equal(p.q("restore-ack").checked, false);
  assert.equal(p.q("a18-force").disabled, true);
  p.q("a18-force").click(); assert.equal(p.names().includes("reconfirm"), false);
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  p.q("restore-master-pw").value = "m2"; p.q("restore-master-pw").fire("input");
  p.q("a18-force").click();
  assert.deepEqual(p.calls.find(c => c.name === "reconfirm")!.args, [9, "m2"]);
  p.handle.showRestoreResult({ outcome: "DefinitivelyNotCommitted", reason: "x" });
  assert.equal(p.q("restore-ack").checked, false);
  const q = setup(); await validated(q); q.q("to-restore").click();
  q.q("restore-ack").checked = true; q.q("restore-ack").fire("change"); q.q("restore-master-pw").value = "m"; q.q("restore-master-pw").fire("input");
  q.q("restore-submit").click();
  q.handle.showRestoreResult({ outcome: "RevisionChanged", currentContentRevision: 2 } as any);
  q.q("a18-cancel").click();
  assert.ok(q.names().includes("cancelRestore"));
});

test("file change resets restore consent and stale results", async () => {
  const p = setup();
  await validated(p); p.q("to-restore").click();
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  p.q("restore-back").click();
  await pickFile(p, "another");
  assert.equal(p.q("restore-ack").checked, false);
  assert.equal(p.vis("to-restore"), false);
});

test("A17 unknown outcome is read-only and superseded / committed are not local success", async () => {
  const p = setup();
  await validated(p); p.q("to-restore").click();
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change"); p.q("restore-master-pw").value = "m"; p.q("restore-master-pw").fire("input");
  p.q("restore-submit").click();
  assert.equal(p.q("restore-submit").disabled, true, "in-flight restore can't be resent");
  p.handle.showRestoreResult({ outcome: "StillUnknown" } as any);
  assert.ok(p.text().includes(ru.t("restoreReadOnlyNotice")));
  assert.equal(p.q("restore-submit").disabled, true);
  p.handle.showRestoreResult({ outcome: "Superseded", newGeneration: null });
  assert.ok(/вытеснено/.test(p.text()));
});

test("B23: notify the shell only when the download starts, clear it on decline", () => {
  let pending = false;
  const p = setup({ onDownloadStarted: () => { pending = true; }, onDeclineSaved: () => { pending = false; } });
  p.q("create").click(); p.q("format-plaintext").click(); p.q("master-pw").value = crypto.randomUUID();
  p.q("submit-master").click();
  assert.equal(pending, false);
  p.handle.showExportedFile({ ok: true, encrypted: false, fileJson: "{}" });
  assert.equal(pending, true);
  p.q("confirm-no").click();
  assert.equal(pending, false);
  p.handle.dispose();
});

test("B24: only confirmed local loading finishes the replacement", async () => {
  for (const loading of [true, false]) {
    const p = setup(); await validated(p); p.q("to-restore").click();
    p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
    p.q("restore-master-pw").value = crypto.randomUUID(); p.q("restore-master-pw").fire("input");
    p.q("restore-submit").click();
    p.handle.showRestoreResult({ outcome: "Committed", newGeneration: 2, ...(loading ? {localLoadPending: true as const} : {}) });
    assert.equal(p.q("restore-status").textContent.includes("Хранилище восстановлено"), !loading);
    assert.equal(p.q("restore-status").textContent.includes("синхронизац"), loading);
    assert.equal(p.q("restore-submit").disabled, true);
    p.handle.dispose();
  }
});

test("mask and dispose drop secrets and ignore late results", async () => {
  const p = setup();
  await validated(p); p.q("to-restore").click();
  p.q("restore-master-pw").value = "m";
  p.handle.mask();
  assert.equal(p.q("restore-master-pw").value, "");
  assert.equal(p.q("decrypt-pw").value, "");
  assert.equal(p.root.dataset.step, "home");
  p.handle.dispose();
  const before = downloads.length;
  p.handle.showExportedFile({ ok: true, fileJson: "{}" });
  assert.equal(downloads.length, before);
});

test("English strings render", () => {
  const p = setup({}, en);
  p.q("create").click();
  assert.ok(/With password/.test(p.q("format-encrypted").textContent));
});

test("diagnostics: last successful sync label, local-only, copy just the code", () => {
  const snap = { appVersion: "1", clientWasmSha256: "abc", mode: "Unlocked", outboxCount: 1, draftCount: 0, lastSyncAt: "2026-01-01T00:00:00Z", lastErrorCode: "STATUS_503" } as any;
  const copied: string[] = [];
  const root = renderDiagnosticsPanel({ i18n: ru, snapshot: snap, onCopy: x => copied.push(x), onClose: () => {} }) as unknown as FakeNode;
  const txt = all(root).map(n => n.textContent).join("\n");
  assert.ok(txt.includes("Последняя успешная синхронизация"));
  assert.equal(txt.includes("abc"), false);
  all(root).find(n => n.dataset.bk === "diag-copy")!.click();
  assert.deepEqual(copied, ["STATUS_503"]);
});

test("clear: filters, exact confirmation, consent and results", () => {
  const p = setup({ onListClear: () => {}, onClear: (...args: any[]) => p.calls.push({ name: "clear", args }) });
  const list = () => p.handle.showClearList([
    { entryId: "1", title: "Alpha", entryType: "SimpleNote", tagIds: ["t"] },
    { entryId: "2", title: "Beta", entryType: "Password", tagIds: ["t"] },
    { entryId: "3", title: "Gamma", entryType: "SimpleNote", tagIds: ["deleted-tag"] },
  ], [{ tagId: "t", name: "Семья", count: 2 }, { tagId: "u", name: "Unused", count: 0 }] as any);
  const chip = (text: string) => all(p.root).find(n => n.className === "tag-chip" && n.textContent === text)!;
  p.q("open-clear").click();
  assert.equal(p.q("clear-next").disabled, true, "nothing to confirm before the list arrives");
  list();
  assert.match(p.q("clear-scope").textContent, /всё хранилище: 3/);
  assert.equal(chip("Unused"), undefined);
  chip("Семья").click(); chip(ru.entryTypeLabel("SimpleNote")).click();
  assert.match(p.q("clear-scope").textContent, /1 из 3/);
  p.q("clear-next").click();
  assert.ok(p.text().includes("Alpha") && !p.text().includes("Beta"));
  assert.equal(p.q("clear-submit").disabled, true);
  p.q("clear-master-pw").value = "m"; p.q("clear-master-pw").fire("input");
  assert.equal(p.q("clear-submit").disabled, true, "password alone is not enough");
  p.q("clear-ack").checked = true; p.q("clear-ack").fire("change");
  p.q("clear-submit").click(); p.q("clear-submit").click();
  assert.deepEqual(p.calls, [{ name: "clear", args: [["1"], { types: ["SimpleNote"], tagIds: ["t"] }, "m"] }]);
  assert.equal(p.q("clear-master-pw").value, "");
  p.handle.showClearResult({ ok: false, deleted: 0, left: 1, code: "fresh_auth_failed" });
  assert.ok(p.vis("clear-error") && p.root.dataset.step === "clearConfirm");
  p.q("clear-master-pw").value = "m"; p.q("clear-ack").checked = true; p.q("clear-ack").fire("change");
  p.q("clear-submit").click();
  p.handle.showClearResult({ ok: false, deleted: 1, left: 2, code: "local_storage_error" });
  assert.equal(p.root.dataset.step, "home");
  assert.ok(p.vis("clear-done") && /Не удалено: 2/.test(p.q("home-note").textContent));
  p.q("open-clear").click(); list(); p.q("clear-next").click();
  p.handle.mask();
  assert.equal(p.root.dataset.step, "home");
  assert.equal(p.text().includes("Alpha"), false);
});
