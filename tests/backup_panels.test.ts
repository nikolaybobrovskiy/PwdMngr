import assert from "node:assert/strict";
import test from "node:test";
import { renderBackupRestorePanel, renderDiagnosticsPanel } from "../web/src/ui/backupPanels.ts";
import { I18nController } from "../web/src/i18n/messages.ts";

class NodeStub {
  tagName: string; type = ""; placeholder = ""; value = ""; className = ""; textContent = ""; hidden = false; checked = false; disabled = false; accept = ""; href = ""; download = ""; dataset: Record<string, string> = {}; children: NodeStub[] = []; parent: NodeStub | null = null; files: any[] = [];
  listeners: Record<string, (() => void)[]> = {};
  constructor(tag: string) { this.tagName = tag; }
  append(...nodes: NodeStub[]) { for (const n of nodes) { n.parent = this; this.children.push(n); } }
  replaceChildren(...nodes: NodeStub[]) { this.children = []; this.append(...nodes); }
  addEventListener(name: string, fn: () => void) { (this.listeners[name] ??= []).push(fn); }
  setAttribute(_name: string, _value: string) {}
  click() { if (!this.disabled) for (const fn of this.listeners.click ?? []) fn(); }
  fire(name: string) { for (const fn of this.listeners[name] ?? []) fn(); }
}
(globalThis as any).document = { createElement: (tag: string) => new NodeStub(tag) };
(URL as any).createObjectURL = () => "blob:synthetic";
(URL as any).revokeObjectURL = () => {};
const i18n = new I18nController({ getDeviceLang: () => "ru" });
function all(node: any): NodeStub[] { return [node, ...node.children.flatMap(all)]; }
function shown(n: NodeStub | null): boolean { for (; n; n = n.parent) if (n.hidden) return false; return true; }
function panel(overrides: any = {}) {
  const calls: any[] = [];
  const noop = () => {};
  const handle = renderBackupRestorePanel({ i18n, backupMeta: { lastConfirmedBackupAt: null, lastRestoreAt: null, lastRestoreSourceCreatedAt: null } as any, hasPendingExportConfirm: false, canRestoreOnline: true, onCheckBackupPassword: noop, onExportEncrypted: (...x) => calls.push(x), onExportPlaintext: (...x) => calls.push(x), onConfirmSaved: noop, onInspectBackup: noop, onValidateBackup: noop, onRestoreOnline: (...x) => calls.push(x), onReconfirmRestore: noop, onCancelRestore: noop, onClose: noop, ...overrides });
  const nodes = () => all(handle.element);
  const q = (key: string) => nodes().find(n => n.dataset.bk === key)!;
  return { handle, calls, nodes, q };
}
async function validate(p: ReturnType<typeof panel>, body: string, backup: any) {
  p.q("open-verify").click();
  const file = p.q("file");
  file.files = [{ text: async () => body }]; file.fire("change"); await Promise.resolve();
  p.handle.showHeaderInfo({ kind: "Plaintext" } as any);
  p.q("verify").click();
  if (backup) p.handle.showValidationResult({ ok: true, backup });
}
const B1 = { formatVersion: 1, encrypted: false, createdAt: "2026-01-01", entryCount: 1, bankCount: 0, archivedBankCount: 0 };

test("export requires an explicit format and plain warning has no checkbox", () => {
  const { q, calls, nodes } = panel();
  assert.equal(nodes().some(n => n.tagName === "select"), false, "format is a step, not a preselected control");
  q("submit-master").click();
  assert.equal(calls.length, 0);
  q("create").click(); q("format-plaintext").click();
  assert.equal(nodes().filter(n => n.type === "checkbox" && shown(n)).length, 0);
  assert.ok(nodes().some(n => shown(n) && n.textContent.includes("без шифрования")));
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
  const p = panel();
  await validate(p, "file", B1);
  p.q("to-restore").click();
  const restore = p.q("restore-submit"), ack = p.q("restore-ack"), password = p.q("restore-master-pw");
  restore.click(); assert.equal(p.calls.length, 0);
  ack.checked = true; ack.fire("change"); restore.click(); assert.equal(p.calls.length, 0);
  password.value = "current"; password.fire("input"); p.handle.setCanRestoreOnline(false); restore.click(); assert.equal(p.calls.length, 0);
  p.handle.setCanRestoreOnline(true);
  restore.click(); assert.equal(p.calls.length, 0, "reconnect requires consent again");
  ack.checked = true; ack.fire("change"); password.value = "current"; password.fire("input");
  restore.click(); assert.equal(p.calls.length, 1);
});
test("old validation result cannot restore a newly selected file", async () => {
  const p = panel();
  await validate(p, "first", null);
  const file = p.q("file");
  file.files = [{ text: async () => "second" }]; file.fire("change"); await Promise.resolve();
  p.handle.showValidationResult({ ok: true, backup: { ...B1, encrypted: true, entryCount: 42 } as any });
  assert.equal(p.nodes().some(n => n.textContent.includes("42")), false);
  assert.equal(shown(p.q("to-restore")), false);
});
test("restore outcomes distinguish supersession and server commit from local loading", () => {
  const { handle, nodes } = panel();
  handle.showRestoreResult({ outcome: "Superseded", newGeneration: 4 });
  assert.ok(nodes().some(n => n.textContent.includes("вытеснено")));
  handle.showRestoreResult({ outcome: "Committed", newGeneration: 5 });
  assert.ok(nodes().some(n => n.textContent.includes("сервер") && n.textContent.toLowerCase().includes("загруз")));
});
test("revision change from an old file cannot request reconfirmation for a new selection", async () => {
  const p = panel();
  await validate(p, "first", B1);
  p.q("to-restore").click();
  p.q("restore-ack").checked = true; p.q("restore-ack").fire("change");
  p.q("restore-master-pw").value = "current"; p.q("restore-master-pw").fire("input");
  p.q("restore-submit").click();
  const file = p.q("file");
  file.files = [{ text: async () => "second" }]; file.fire("change"); await Promise.resolve();
  p.handle.showRestoreResult({ outcome: "RevisionChanged", currentContentRevision: 3 } as any);
  assert.equal(p.q("a18").hidden, true);
});
