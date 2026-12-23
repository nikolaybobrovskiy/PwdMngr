import assert from "node:assert/strict";
import test from "node:test";

import type {
  vault_domain_DraftPayload,
  vault_domain_EntryType,
  vault_domain_IndexedEntry,
  vault_domain_VaultEntryPayload,
} from "../generated/ak0/ClientCore/ClientCore.ts";
import { I18nController } from "../web/src/i18n/messages.ts";

// ---------- minimal fake DOM (no dependencies) ----------
class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  className = "";
  id = "";
  type = "";
  value = "";
  placeholder = "";
  checked = false;
  disabled = false;
  hidden = false;
  rows = 0;
  accept = "";
  ariaLabel: string | null = null;
  files: unknown[] | null = null;
  required = false;
  open = false;
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  private ownText = "";
  private listeners: Record<string, Array<(e: unknown) => void>> = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.children = [];
    this.ownText = v;
  }
  append(...nodes: FakeNode[]) {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
  }
  prepend(...nodes: FakeNode[]) {
    for (const n of nodes) n.parent = this;
    this.children.unshift(...nodes);
  }
  replaceChildren(...nodes: FakeNode[]) {
    this.children = [];
    this.ownText = "";
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
    this.parent = null;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  getAttribute(k: string) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k: string) {
    delete this.attrs[k];
  }
  addEventListener(ev: string, fn: (e: unknown) => void) {
    (this.listeners[ev] ??= []).push(fn);
  }
  dispatchEvent(e: { type: string }) {
    for (const fn of this.listeners[e.type] ?? []) fn(e);
    return true;
  }
  click() {
    if (this.disabled) return;
    this.dispatchEvent({ type: "click" });
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
  }
  focus() {}
  all(): FakeNode[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  querySelectorAll(sel: string): FakeNode[] {
    const tag = sel.toUpperCase();
    return this.all().filter((n) => n.tagName === tag);
  }
}
(globalThis as unknown as { document: unknown }).document = {
  createElement: (tag: string) => new FakeNode(tag),
};

const forms = await import("../web/src/ui/entryForms.ts");

// ---------- helpers ----------
const byText = (root: FakeNode, text: string) =>
  root.all().filter((n) => n.tagName === "BUTTON" && n.textContent === text);
const btn = (root: FakeNode, text: string) => {
  const b = byText(root, text);
  assert.equal(b.length, 1, `expected one button "${text}", got ${b.length}`);
  return b[0];
};
const allText = (root: FakeNode) => root.textContent;
function ru(): I18nController {
  const mem = new Map<string, string>();
  const c = new I18nController({
    storage: { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => void mem.set(k, v), removeItem: (k) => void mem.delete(k) },
    getDeviceLang: () => "en-US",
  });
  c.setPreference("ru");
  return c;
}

function payload(t: vault_domain_EntryType, patch: Partial<vault_domain_VaultEntryPayload> = {}): vault_domain_VaultEntryPayload {
  return { ...forms.createEmptyPayload(t), title: "Synthetic", ...patch } as vault_domain_VaultEntryPayload;
}
function indexed(p: vault_domain_VaultEntryPayload): vault_domain_IndexedEntry {
  return { entryId: "e1", changeSeq: 7, payload: p } as unknown as vault_domain_IndexedEntry;
}
function detail(p: vault_domain_VaultEntryPayload, extra: Record<string, unknown> = {}) {
  const copies: Array<[string, string, unknown]> = [];
  let deleted = 0;
  const h = forms.renderEntryDetailView({
    entry: indexed(p),
    bankName: null,
    bankArchived: false,
    safeUrl: null,
    hasDraft: false,
    readOnly: false,
    onFavorite: () => {},
    onEdit: () => {},
    onDelete: () => void deleted++,
    onClose: () => {},
    onCopy: (text: string, label: string, isPassword?: boolean) => void copies.push([text, label, isPassword]),
    ...extra,
  } as Parameters<typeof forms.renderEntryDetailView>[0]);
  return { h, root: h.element as unknown as FakeNode, copies, deleted: () => deleted };
}
function draftOf(p: vault_domain_VaultEntryPayload): vault_domain_DraftPayload {
  return { draftId: "d1", targetEntryId: null, baseServerVersion: 0, updatedAt: "2026-01-01T00:00:00Z", entry: p } as unknown as vault_domain_DraftPayload;
}
function editor(p: vault_domain_VaultEntryPayload, extra: Record<string, unknown> = {}) {
  const saved: vault_domain_DraftPayload[] = [];
  const h = forms.renderEntryEditor({
    initialDraft: draftOf(p),
    conflict: { kind: "Clean" },
    selectableBanks: [],
    onDraftChanged: () => {},
    onSaveNormal: (d) => void saved.push(d),
    onSaveAnywayOutdated: () => {},
    onReloadDiscardOutdated: () => {},
    onSaveAsNewDeleted: () => {},
    onDiscardCancel: () => {},
    onOpenPasswordGenerator: () => {},
    ...extra,
  } as Parameters<typeof forms.renderEntryEditor>[0]);
  return { h, root: h.element as unknown as FakeNode, saved };
}

// ---------- detail ----------
test("detail: copy flag true only for password; PIN never copyable", () => {
  const card = payload("PaymentCard", {
    card: { bankId: null, cardholder: "A B", cardNumber: "4111111111111111", expiration: "12/30", cvv: "123", pin: "9999", notes: "n" },
  });
  const d = detail(card);
  for (const b of byText(d.root, "Copy")) b.click();
  assert.ok(d.copies.length >= 4);
  assert.ok(d.copies.every(([, , f]) => f === false));
  assert.ok(!d.copies.some(([v]) => v === "9999"), "PIN copied");
  assert.ok(!allText(d.root).includes("9999"), "PIN shown while masked");

  const w = detail(payload("WebsiteLogin", { website: { url: "https://x.test", username: "u", email: "", password: "pw-synthetic", notes: "" } }));
  for (const b of byText(w.root, "Copy")) b.click();
  const pw = w.copies.find(([v]) => v === "pw-synthetic");
  assert.equal(pw?.[2], true);
  assert.ok(w.copies.filter(([v]) => v !== "pw-synthetic").every(([, , f]) => f === false));
});

test("detail: all entry types wait for a confirmed favorite and expose it to Edit", () => {
  for (const { id } of forms.ENTRY_TYPES) {
    const calls: boolean[] = [];
    const d = detail(payload(id), { i18n: ru(), onFavorite: (value: boolean) => calls.push(value),
      onEdit: (value: boolean) => calls.push(value) });
    const star = d.root.all().find(n => n.dataset.icon === "star")!;
    assert.equal(star.ariaLabel, "Избранное");
    star.click();
    assert.deepEqual(calls, [true]);
    assert.equal(star.getAttribute("aria-pressed"), "false");
    d.h.setFavorite(true);
    assert.equal(star.getAttribute("aria-pressed"), "true");
    btn(d.root, "Изменить").click();
    star.click();
    assert.deepEqual(calls, [true, true, false]);
    const locked = detail(payload(id, { favorite: true }), { readOnly: true });
    const readOnly = locked.root.all().find(n => n.dataset.icon === "star")!;
    assert.equal(readOnly.disabled, true);
    assert.equal(readOnly.getAttribute("aria-pressed"), "true");
  }
});

test("detail: RU localization, no seq, one deletion warning before onDelete", () => {
  const d = detail(payload("Password", { password: { username: "", password: "pw", notes: "" } }), { i18n: ru() });
  const t = allText(d.root);
  assert.ok(!/seq/i.test(t));
  assert.ok(t.includes("Пароль"));
  btn(d.root, "Удалить").click();
  assert.equal(d.deleted(), 0, "deleted without confirmation");
  const confirmBtn = d.root.all().filter((n) => n.tagName === "BUTTON" && n.className.includes("entry-delete-confirm"));
  assert.equal(confirmBtn.length, 1);
  confirmBtn[0].click();
  assert.equal(d.deleted(), 1);
});

test("detail: passport shows combined series/number formatted, copies raw", () => {
  const d = detail(payload("Passport", { passport: { ...forms.createEmptyPayload("Passport").passport!, number: "4510123456" } }));
  assert.equal(byText(d.root, "Reveal").length, 0, "B14 uses a single visible field");
  assert.ok(allText(d.root).includes("4510 123456"));
  assert.ok(allText(d.root).includes("Series and number"));
  btn(d.root, "Copy").click();
  assert.equal(d.copies[0][0], "4510123456");
});

test("B5–B16: all seven forms share the editor header, title and save dock", () => {
  for (const { id } of forms.ENTRY_TYPES) {
    const e = editor(payload(id, { title: "Sample" }));
    assert.equal(e.root.dataset.entryType, id);
    assert.ok(e.root.all().some(n => n.className === "editor-status"));
    assert.ok(e.root.all().some(n => n.className.includes("editor-dock")));
    assert.equal(e.root.all().filter(n => n.id === "entry-title").length, 1);
    if (id === "Passport") assert.ok(!e.root.all().some(n => n.type === "password"));
  }
});

test("detail: simple note visible, secure note masked; safe text only", () => {
  const s = detail(payload("SimpleNote", { simpleNote: { body: "<img src=x onerror=1>" } }));
  assert.ok(allText(s.root).includes("<img src=x onerror=1>"));
  const sec = detail(payload("SecureNote", { secureNote: { body: "secret-body" } }));
  assert.ok(!allText(sec.root).includes("secret-body"));
});

// ---------- editor ----------
test("editor: required validation per type", () => {
  const cases: Array<[vault_domain_EntryType, Partial<vault_domain_VaultEntryPayload>, boolean, string[]]> = [
    ["WebsiteLogin", { title: "T" }, true, []],
    ["PaymentCard", { title: "T" }, true, []],
    ["WebsiteLogin", { title: "  " }, false, ["entry-error-title"]],
    ["PaymentCard", { title: "" }, false, ["entry-error-title"]],
    ["Password", { title: "T" }, false, ["entry-error-password"]],
    ["Password", { title: "T", password: { username: "", password: " ", notes: "" } }, false, ["entry-error-password"]],
    ["Password", { title: "", password: { username: "", password: "", notes: "" } }, false, ["entry-error-title", "entry-error-password"]],
    ["Password", { title: "T", password: { username: "", password: "p", notes: "" } }, true, []],
    ["Code", { title: "T" }, false, ["entry-error-code"]],
    ["Code", { title: "", code: { code: "", notes: "" } }, false, ["entry-error-title", "entry-error-code"]],
    ["Code", { title: "T", code: { code: "123", notes: "" } }, true, []],
    ["Passport", { title: "" }, false, ["entry-error-title"]],
    ["SecureNote", { title: "" }, false, ["entry-error-title"]],
    ["SimpleNote", { title: "" }, false, ["entry-error-title"]],
  ];
  for (const [t, patch, ok, expectedErrIds] of cases) {
    const e = editor(payload(t, patch));
    // Empty form must NOT show errors before Save is pressed.
    assert.equal(e.root.all().some((n) => n.className.includes("field-error") && !n.hidden), false, `${t} clean before save`);
    btn(e.root, "Save").click();
    assert.equal(e.saved.length, ok ? 1 : 0, `${t} ${JSON.stringify(patch)}`);
    const visibleErrs = e.root.all().filter((n) => n.className.includes("field-error") && !n.hidden);
    assert.deepEqual(visibleErrs.map((n) => n.id), expectedErrIds, `${t} ${JSON.stringify(patch)} inline errors`);
    if (!ok) {
      assert.ok(e.root.all().every((n) => !n.className.includes("form-error") || n.hidden), `${t} bottom form-error stays hidden for field errors`);
      assert.ok(e.root.all().some((n) => n.getAttribute("aria-invalid") === "true"), `${t} aria-invalid set`);
    }
  }

  // Fixing one field clears ONLY that field's error while keeping the remaining error.
  const pw = editor(payload("Password", { title: "", password: { username: "", password: "", notes: "" } }));
  btn(pw.root, "Save").click();
  assert.equal(pw.root.all().filter((n) => n.className.includes("field-error") && !n.hidden).length, 2);
  const titleInp = pw.root.all().find((n) => n.id === "entry-title");
  if (!titleInp) throw new Error("expected title input");
  titleInp.value = "My Password";
  titleInp.dispatchEvent(new Event("input"));
  const remaining = pw.root.all().filter((n) => n.className.includes("field-error") && !n.hidden);
  assert.deepEqual(remaining.map((n) => n.id), ["entry-error-password"]);
  assert.equal(titleInp.getAttribute("aria-invalid"), null);
});

test("editor: setSaving disables save + inputs and allows retry", () => {
  const e = editor(payload("WebsiteLogin", { title: "T" }));
  assert.equal(typeof e.h.setSaving, "function");
  e.h.setSaving(true);
  btn(e.root, "Saving…").click();
  assert.equal(e.saved.length, 0);
  assert.ok(e.root.querySelectorAll("input").every((i) => i.disabled));
  e.h.setSaving(false);
  btn(e.root, "Save").click();
  assert.equal(e.saved.length, 1);
});

test("editor: secure note masked w/ reveal, simple note visible; generator + RU", () => {
  const sec = editor(payload("SecureNote", { secureNote: { body: "b" } }));
  const ta = sec.root.querySelectorAll("textarea")[0];
  assert.ok(ta.className.includes("secure-text-masked"));
  btn(sec.root, "Reveal").click();
  assert.ok(!ta.className.includes("secure-text-masked"));
  sec.h.maskAllSecrets();
  assert.ok(ta.className.includes("secure-text-masked"));

  const sn = editor(payload("SimpleNote", { simpleNote: { body: "b" } }));
  assert.ok(!sn.root.querySelectorAll("textarea")[0].className.includes("secure-text-masked"));

  const w = editor(payload("WebsiteLogin", { title: "T" }), { i18n: ru() });
  assert.ok(allText(w.root).includes("Сохранить"));
  assert.ok(!/A16|\(manual\)/.test(allText(w.root)));
  w.h.applyGeneratedPassword("gen-pw");
  btn(w.root, "Сохранить запись").click();
  assert.equal(w.saved[0].entry.website?.password, "gen-pw");
});

test("editor: card OCR apply still fills fields, never CVV/PIN", () => {
  const e = editor(payload("PaymentCard", { title: "T" }), { onScanCardPhoto: () => {} });
  e.h.showCardOcrSuggestion({ cardholder: "IVAN P", cardNumber: "4111111111111111", expiration: "01/30" } as never);
  btn(e.root, "Apply suggestions").click();
  btn(e.root, "Save").click();
  const c = e.saved[0].entry.card!;
  assert.equal(c.cardholder, "IVAN P");
  assert.equal(c.cardNumber, "4111111111111111");
  assert.equal(c.cvv, "");
  assert.equal(c.pin, "");
});

test("bank manager: RU, no technical labels", () => {
  const el = forms.renderBankManagerPanel({ banks: [], readOnly: false, onSaveBank: () => {}, onClose: () => {}, i18n: ru() }) as unknown as FakeNode;
  assert.ok(!/A16|EN\/RU/.test(allText(el)));
  assert.ok(allText(el).includes("Закрыть"));
});

test("linked draft deletion requires a single explicit confirmation", () => {
  const d = detail(payload("WebsiteLogin"), { hasDraft: true, i18n: ru() });
  btn(d.root, "Удалить").click();
  assert.match(allText(d.root), /всех устройств.*синхронизац/);
  assert.match(allText(d.root), /черновик.*только.*устройств/);
  assert.match(allText(d.root), /аккаунт.*не изменится/);
  btn(d.root, "Отмена").click();
  assert.equal(d.deleted(), 0);
  btn(d.root, "Удалить").click();
  btn(d.root, "Удалить запись и черновик").click();
  assert.equal(d.deleted(), 1);
});

test("history is individually revealed and cleared on mask in detail and editor", () => {
  const p = payload("WebsiteLogin", { website: { url: "", username: "", email: "", password: "", notes: "", passwordHistory: [{ value: "old-secret-1", replacedAt: "2026-01-02T03:04:00Z" }, { value: "old-secret-2", replacedAt: "2026-01-01T03:04:00Z" }] } as never });
  for (const view of [detail(p), editor(p)]) {
    const root = view.root;
    const byClass = (name: string) => root.all().filter(n => n.className.split(" ").includes(name));
    assert.equal(byClass("password-history-open").length, 1);
    byClass("password-history-open")[0].click();
    assert.ok(!allText(root).includes("old-secret-1"));
    assert.equal(byClass("password-history-reveal").length, 2);
    byClass("password-history-reveal")[0].click();
    assert.ok(allText(root).includes("old-secret-1"));
    assert.ok(!allText(root).includes("old-secret-2"));
    view.h.maskAllSecrets();
    assert.ok(!allText(root).includes("old-secret-1"));
  }
});

test("B11: a late offline card identifies its missing bank and lets the user explicitly unlink it", () => {
  const p = payload("PaymentCard");
  const late = { ...p, card: { ...p.card!, bankId: "missing" } };
  assert.ok(allText(detail(late).root).includes("Bank unavailable"));
  const edit = editor(late);
  const select = edit.root.all().find(n => n.tagName === "SELECT")!;
  assert.ok(select.all().some(n => n.tagName === "OPTION" && n.value === "missing" && n.disabled));
  assert.equal(edit.h.getCurrentDraft().entry.card?.bankId, "missing");
  select.value = "";
  select.dispatchEvent({ type: "change" });
  assert.equal(edit.h.getCurrentDraft().entry.card?.bankId, null);
});

test("bank deletion requires confirmation and forwards exact version", () => {
  const calls: unknown[] = [];
  const root = forms.renderBankManagerPanel({ banks: [{ bankId: "bank-1", changeSeq: 42, payload: { name: "Bank", archived: true } } as never], readOnly: false, onSaveBank: () => {}, onDeleteBank: (id: string, seq: number) => calls.push([id, seq]), onClose: () => {}, i18n: ru() } as never) as unknown as FakeNode;
  assert.equal(byText(root, "Восстановить").length, 0);
  btn(root, "Удалить").click();
  assert.match(allText(root), /проверим карты и черновики на этом устройстве/i);
  assert.deepEqual(calls, []);
  btn(root, "Удалить банк").click();
  assert.deepEqual(calls, [["bank-1", 42]]);
});

test("history absent for codes and empty histories; close removes revealed text", () => {
  const withHistory = { username: "", password: "current", notes: "", passwordHistory: [{ value: "previous", replacedAt: "2026-01-02T03:04:00Z" }] };
  const code = detail(payload("Code", { code: { code: "123", notes: "", passwordHistory: withHistory.passwordHistory } as never }));
  assert.ok(!code.root.all().some(n => n.className === "password-history-open"));
  const empty = detail(payload("Password", { password: { username: "", password: "x", notes: "", passwordHistory: null } as never }));
  assert.ok(!empty.root.all().some(n => n.className === "password-history-open"));
  const d = detail(payload("Password", { password: withHistory as never }));
  d.root.all().find(n => n.className === "password-history-open")!.click();
  d.root.all().find(n => n.className === "password-history-reveal")!.click();
  assert.ok(allText(d.root).includes("previous"));
  btn(d.root, "Close").click();
  assert.ok(!allText(d.root).includes("previous"));
});

test("read-only banks have no edit controls and deletion busy permits retry", () => {
  const root = forms.renderBankManagerPanel({ banks: [{ bankId: "b", changeSeq: 1, payload: { name: "old", archived: true } } as never], readOnly: true, onSaveBank: () => {}, onDeleteBank: () => {}, onClose: () => {} }) as unknown as FakeNode;
  assert.equal(root.querySelectorAll("input").length, 0);
  assert.equal(byText(root, "Delete").length, 0);
  const d = detail(payload("WebsiteLogin"), { hasDraft: true });
  btn(d.root, "Delete").click();
  d.h.setDeleting(true);
  btn(d.root, "Delete entry and draft").click();
  assert.equal(d.deleted(), 0);
  d.h.setDeleting(false);
  btn(d.root, "Delete entry and draft").click();
  assert.equal(d.deleted(), 1);
});

test("editor and history block copy and cut events", () => {
  const p = payload("Password", { password: { username: "", password: "current", notes: "", passwordHistory: [{ value: "previous", replacedAt: "2026-01-02T03:04:00Z" }] } as never });
  for (const root of [detail(p).root.all().find(n => n.className === "password-history")!, editor(p).root]) {
    for (const type of ["copy", "cut"]) {
      let blocked = false;
      root.dispatchEvent({ type, preventDefault: () => { blocked = true; } } as never);
      assert.equal(blocked, true, `${type} must be blocked`);
    }
  }
});
