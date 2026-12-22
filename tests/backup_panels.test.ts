import assert from "node:assert/strict";
import test from "node:test";
import { renderBackupRestorePanel, renderDiagnosticsPanel } from "../web/src/ui/backupPanels.ts";
import { I18nController } from "../web/src/i18n/messages.ts";

class NodeStub {
  tagName: string; type = ""; placeholder = ""; value = ""; className = ""; textContent = ""; hidden = false; checked = false; disabled = false; accept = ""; dataset: Record<string, string> = {}; children: NodeStub[] = []; files: any[] = [];
  listeners: Record<string, (() => void)[]> = {};
  constructor(tag: string) { this.tagName = tag; }
  append(...nodes: NodeStub[]) { this.children.push(...nodes); }
  addEventListener(name: string, fn: () => void) { (this.listeners[name] ??= []).push(fn); }
  setAttribute(_name: string, _value: string) {}
  click() { if (!this.disabled) for (const fn of this.listeners.click ?? []) fn(); }
  fire(name: string) { for (const fn of this.listeners[name] ?? []) fn(); }
}
(globalThis as any).document = { createElement: (tag: string) => new NodeStub(tag) };
const i18n = new I18nController({ getDeviceLang: () => "ru" });
function all(node: any): NodeStub[] { return [node, ...node.children.flatMap(all)]; }
function panel(overrides: any = {}) {
  const calls: any[] = [];
  const noop = () => {};
  const handle = renderBackupRestorePanel({ i18n, backupMeta: { lastConfirmedBackupAt: null, lastRestoreAt: null, lastRestoreSourceCreatedAt: null } as any, hasPendingExportConfirm: false, canRestoreOnline: true, onCheckBackupPassword: noop, onExportEncrypted: (...x) => calls.push(x), onExportPlaintext: (...x) => calls.push(x), onConfirmSaved: noop, onInspectBackup: noop, onValidateBackup: noop, onRestoreOnline: (...x) => calls.push(x), onReconfirmRestore: noop, onCancelRestore: noop, onClose: noop, ...overrides });
  return { handle, calls, nodes: all(handle.element) };
}
test("export requires an explicit format and plain warning has no checkbox", () => {
  const { nodes, calls } = panel();
  const select = nodes.find(n => n.tagName === "select")!;
  assert.equal(select.value, "");
  nodes.find(n => n.textContent === i18n.t("exportNowBtn"))!.click();
  assert.equal(calls.length, 0);
  select.value = "plaintext"; select.fire("change");
  assert.equal(nodes.filter(n => n.type === "checkbox").length, 1);
  assert.ok(nodes.some(n => !n.hidden && n.textContent.includes("без шифрования")));
});
test("diagnostics copy contains only error code and is absent without it", () => {
  const snapshot = { appVersion: "1", mode: "Unlocked", outboxCount: 2, draftCount: 3, lastSyncAt: null, lastErrorCode: "STATUS_503" } as any;
  const copied: string[] = [];
  const root = renderDiagnosticsPanel({ i18n, snapshot, onCopy: x => copied.push(x), onClose: () => {} });
  const button = all(root).find(n => n.tagName === "button" && n.textContent.includes("код"))!;
  button.click(); assert.deepEqual(copied, ["STATUS_503"]);
  const root2 = renderDiagnosticsPanel({ i18n, snapshot: { ...snapshot, lastErrorCode: null }, onCopy: () => {}, onClose: () => {} });
  assert.equal(all(root2).some(n => n.tagName === "button" && n.textContent.includes("код")), false);
});
test("restore requires acknowledgement, password and online state", async () => {
  const { handle, calls, nodes } = panel();
  const file = nodes.find(n => n.type === "file")!;
  file.files = [{ text: async () => "file" }]; file.fire("change"); await Promise.resolve();
  handle.showHeaderInfo({ kind: "Plaintext" } as any);
  nodes.find(n => n.textContent === i18n.t("validateOfflineBtn"))!.click();
  handle.showValidationResult({ ok: true, backup: { formatVersion: 1, encrypted: false, createdAt: "2026-01-01", entryCount: 1, bankCount: 0, archivedBankCount: 0 } as any });
  const restore = nodes.find(n => n.textContent === i18n.t("restoreOnlineBtn"))!;
  const ack = nodes.find(n => n.type === "checkbox")!;
  const password = nodes.filter(n => n.placeholder === i18n.t("freshMasterPasswordLabel"))[1];
  restore.click(); assert.equal(calls.length, 0);
  ack.checked = true; restore.click(); assert.equal(calls.length, 0);
  password.value = "current"; handle.setCanRestoreOnline(false); restore.click(); assert.equal(calls.length, 0);
  handle.setCanRestoreOnline(true); restore.click(); assert.equal(calls.length, 1);
});
test("old validation result cannot restore a newly selected file", async () => {
  const { handle, nodes } = panel();
  const file = nodes.find(n => n.type === "file")!;
  file.files = [{ text: async () => "first" }]; file.fire("change"); await Promise.resolve();
  handle.showHeaderInfo({ kind: "Plaintext" } as any);
  nodes.find(n => n.textContent === i18n.t("validateOfflineBtn"))!.click();
  file.files = [{ text: async () => "second" }]; file.fire("change"); await Promise.resolve();
  handle.showValidationResult({ ok: true, backup: { formatVersion: 1, encrypted: true, createdAt: "2026-01-01", entryCount: 42, bankCount: 0, archivedBankCount: 0 } as any });
  assert.equal(nodes.some(n => n.textContent.includes("42")), false);
});
test("restore outcomes distinguish supersession and server commit from local loading", () => {
  const { handle, nodes } = panel();
  handle.showRestoreResult({ outcome: "Superseded", newGeneration: 4 });
  assert.ok(nodes.some(n => n.textContent.includes("вытеснено")));
  handle.showRestoreResult({ outcome: "Committed", newGeneration: 5 });
  assert.ok(nodes.some(n => n.textContent.includes("сервер") && n.textContent.toLowerCase().includes("загруз")));
});
test("revision change from an old file cannot request reconfirmation for a new selection", async () => {
  const { handle, nodes } = panel();
  const file = nodes.find(n => n.type === "file")!;
  file.files = [{ text: async () => "first" }]; file.fire("change"); await Promise.resolve();
  handle.showHeaderInfo({ kind: "Plaintext" } as any);
  nodes.find(n => n.textContent === i18n.t("validateOfflineBtn"))!.click();
  handle.showValidationResult({ ok: true, backup: { formatVersion: 1, encrypted: false, createdAt: "2026-01-01", entryCount: 1, bankCount: 0, archivedBankCount: 0 } as any });
  nodes.find(n => n.type === "checkbox")!.checked = true;
  nodes.filter(n => n.placeholder === i18n.t("freshMasterPasswordLabel"))[1].value = "current";
  nodes.find(n => n.textContent === i18n.t("restoreOnlineBtn"))!.click();
  file.files = [{ text: async () => "second" }]; file.fire("change"); await Promise.resolve();
  handle.showRestoreResult({ outcome: "RevisionChanged", currentContentRevision: 3 } as any);
  const warning = nodes.find(n => n.textContent === i18n.t("restoreRevisionChangedWarn"))!;
  const box = nodes.find(n => n.children.includes(warning))!;
  assert.equal(box.hidden, true);
});
