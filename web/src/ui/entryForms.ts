import type {
  card_ocr_CardOcrSuggestion,
  crypto_format_GeneratedPassword,
  crypto_format_PasswordGenOptions,
  vault_domain_BankChoice,
  vault_domain_DraftConflictStatus,
  vault_domain_DraftPayload,
  vault_domain_EntryType,
  vault_domain_IndexedBank,
  vault_domain_IndexedEntry,
  vault_domain_PasswordReplacement,
  vault_domain_VaultEntryPayload,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import {
  entryTranslator,
  formatCardNumber,
  formatCardNumberInput,
  formatPassportSeriesNumber,
  localizedEntryType,
  type CardNumberInputEdit,
  type EntryLocaleSource,
} from "./entryLabels.ts";
import { createTagStrip, type TagAccess } from "./tags.ts";

/**
 * Thin DOM helpers for all 7 vault entry types, masked detail view with Copy/Reveal,
 * offline CSPRNG Password Generator dialog, A16 Bank Manager, and A25/A26 conflict banners.
 * Never uses innerHTML with untrusted user data; all validation & crypto stay in AK0 WASM.
 */

export const ENTRY_TYPES: readonly { readonly id: vault_domain_EntryType; readonly label: string }[] = [
  { id: "WebsiteLogin", label: "Website login" },
  { id: "PaymentCard", label: "Payment card" },
  { id: "Password", label: "Password" },
  { id: "Code", label: "Code" },
  { id: "Passport", label: "Passport" },
  { id: "SecureNote", label: "Secure note" },
  { id: "SimpleNote", label: "Simple note" },
];

export function entryTypeLabel(t: vault_domain_EntryType): string {
  return ENTRY_TYPES.find((x) => x.id === t)?.label ?? t;
}

export function createEmptyPayload(entryType: vault_domain_EntryType): vault_domain_VaultEntryPayload {
  const base = {
    schemaVersion: 1,
    entryType,
    title: "",
    favorite: false,
  };
  switch (entryType) {
    case "WebsiteLogin":
      return { ...base, website: { url: "", username: "", email: "", password: "", notes: "" } };
    case "PaymentCard":
      return {
        ...base,
        card: {
          bankId: null,
          cardholder: "",
          cardNumber: "",
          expiration: "",
          cvv: "",
          pin: "",
          notes: "",
        },
      };
    case "Password":
      return { ...base, password: { username: "", password: "", notes: "" } };
    case "SecureNote":
      return { ...base, secureNote: { body: "" } };
    case "Code":
      return { ...base, code: { code: "", notes: "" } };
    case "Passport":
      return {
        ...base,
        passport: {
          number: "",
          passportType: "",
          issuingCountry: "",
          issuingAuthority: "",
          issuingAuthorityCode: "",
          issueDate: "",
          expirationDate: "",
          placeOfBirth: "",
        },
      };
    case "SimpleNote":
      return { ...base, simpleNote: { body: "" } };
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: {
    readonly className?: string;
    readonly text?: string;
    readonly type?: string;
    readonly placeholder?: string;
    readonly value?: string;
  },
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (attrs?.className) node.className = attrs.className;
  if (attrs?.text !== undefined) node.textContent = attrs.text;
  if (attrs?.type && "type" in node) (node as HTMLInputElement).type = attrs.type;
  if (attrs?.placeholder && "placeholder" in node) (node as HTMLInputElement).placeholder = attrs.placeholder;
  if (attrs?.value !== undefined && "value" in node) (node as HTMLInputElement).value = attrs.value;
  return node;
}

export interface DetailFieldSpec {
  readonly label: string;
  readonly value: string;
  readonly sensitive: boolean;
  readonly multiline?: boolean;
  readonly copyable?: boolean;
  /** True only for password values; forwarded as onCopy third argument. */
  readonly isPassword?: boolean;
  /** Optional display-only representation (copy always uses `value`). */
  readonly display?: string;
}

export function extractDetailFields(
  entry: vault_domain_VaultEntryPayload,
  bankName: string | null,
  bankArchived: boolean,
  i18n?: EntryLocaleSource,
): readonly DetailFieldSpec[] {
  const t = entryTranslator(i18n);
  switch (entry.entryType) {
    case "WebsiteLogin": {
      const w = entry.website;
      if (!w) return [];
      return [
        { label: t("url"), value: w.url, sensitive: false, copyable: true },
        { label: t("username"), value: w.username, sensitive: false, copyable: true },
        { label: t("email"), value: w.email, sensitive: false, copyable: true },
        { label: t("password"), value: w.password, sensitive: true, copyable: true, isPassword: true },
        { label: t("notes"), value: w.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "PaymentCard": {
      const c = entry.card;
      if (!c) return [];
      const bankLabel = bankName ? (bankArchived ? `${bankName} ${t("archivedSuffix")}` : bankName)
        : c.bankId ? t("bankUnavailable") : "";
      return [
        { label: t("bank"), value: bankLabel, sensitive: false, copyable: false },
        { label: t("cardholder"), value: c.cardholder, sensitive: false, copyable: true },
        {
          label: t("cardNumber"),
          value: c.cardNumber,
          display: formatCardNumber(c.cardNumber),
          sensitive: true,
          copyable: true,
        },
        { label: t("expiration"), value: c.expiration, sensitive: false, copyable: true },
        { label: t("cvv"), value: c.cvv, sensitive: true, copyable: true },
        // PIN: reveal only, never copy.
        { label: t("pin"), value: c.pin, sensitive: true, copyable: false },
        { label: t("notes"), value: c.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "Password": {
      const p = entry.password;
      if (!p) return [];
      return [
        { label: t("username"), value: p.username, sensitive: false, copyable: true },
        { label: t("password"), value: p.password, sensitive: true, copyable: true, isPassword: true },
        { label: t("notes"), value: p.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "SecureNote":
      return [
        { label: t("secureNote"), value: entry.secureNote?.body ?? "", sensitive: true, multiline: true, copyable: true },
      ];
    case "Code": {
      const cd = entry.code;
      if (!cd) return [];
      return [
        { label: t("code"), value: cd.code, sensitive: true, copyable: true },
        { label: t("notes"), value: cd.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "Passport": {
      const pp = entry.passport;
      if (!pp) return [];
      return [
        {
          label: t("seriesNumber"),
          value: pp.number,
          display: formatPassportSeriesNumber(pp.number),
          sensitive: false,
          copyable: true,
        },
        { label: t("passportType"), value: pp.passportType, sensitive: false, copyable: true },
        { label: t("issuingCountry"), value: pp.issuingCountry, sensitive: false, copyable: true },
        { label: t("issuingAuthority"), value: pp.issuingAuthority, sensitive: false, copyable: true },
        { label: t("authorityCode"), value: pp.issuingAuthorityCode, sensitive: false, copyable: true },
        { label: t("issueDate"), value: pp.issueDate, sensitive: false, copyable: true },
        { label: t("expirationDate"), value: pp.expirationDate, sensitive: false, copyable: true },
        { label: t("placeOfBirth"), value: pp.placeOfBirth, sensitive: false, copyable: true },
      ];
    }
    case "SimpleNote":
      return [
        { label: t("note"), value: entry.simpleNote?.body ?? "", sensitive: false, multiline: true, copyable: true },
      ];
  }
}

export interface DetailViewHandle {
  setTagIds(ids: readonly string[]): void;
  refreshTags(): void;
  readonly element: HTMLElement;
  maskAllSecrets(): void;
  setFavorite(value: boolean): void;
  setDeleting(busy: boolean): void;
}

const MASK = "••••••••••••";

type HistoryItem = vault_domain_PasswordReplacement;
function passwordHistory(entry: vault_domain_VaultEntryPayload): readonly HistoryItem[] {
  const field = entry.entryType === "WebsiteLogin" ? entry.website : entry.entryType === "Password" ? entry.password : null;
  return field?.passwordHistory ?? [];
}

function createHistory(items: readonly HistoryItem[], i18n?: EntryLocaleSource): { element: HTMLElement; mask: () => void } {
  const t = entryTranslator(i18n);
  const container = el("span", { className: "password-history" });
  container.addEventListener("copy", (event) => event.preventDefault());
  container.addEventListener("cut", (event) => event.preventDefault());
  const open = el("button", { className: "password-history-open", text: "◷" });
  open.dataset.icon = "clock";
  open.type = "button";
  open.ariaLabel = t("passwordHistory");
  open.setAttribute("title", t("passwordHistory"));
  const panel = el("div", { className: "password-history-panel" });
  panel.hidden = true;
  const masks: Array<() => void> = [];
  for (const item of items) {
    const row = el("div", { className: "password-history-row" });
    const date = new Date(item.replacedAt);
    const dateText = Number.isNaN(date.getTime()) ? item.replacedAt : new Intl.DateTimeFormat(i18n?.getLocale() === "ru" ? "ru-RU" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(date);
    const value = el("code", { className: "password-history-value", text: MASK });
    const toggle = el("button", { className: "password-history-reveal", text: t("reveal") });
    toggle.type = "button";
    let revealed = false;
    const mask = () => { revealed = false; value.textContent = MASK; toggle.textContent = t("reveal"); };
    masks.push(mask);
    toggle.addEventListener("click", () => {
      if (revealed) mask();
      else { revealed = true; value.textContent = item.value; toggle.textContent = t("hide"); }
    });
    row.append(el("time", { text: dateText }), value, toggle);
    panel.append(row);
  }
  const mask = () => { for (const hide of masks) hide(); panel.hidden = true; open.setAttribute("aria-expanded", "false"); };
  open.setAttribute("aria-expanded", "false");
  open.addEventListener("click", () => {
    if (!panel.hidden) mask();
    else { panel.hidden = false; open.setAttribute("aria-expanded", "true"); }
  });
  container.append(open, panel);
  return { element: container, mask };
}

export function renderEntryDetailView(opts: {
  readonly entry: vault_domain_IndexedEntry;
  readonly bankName: string | null;
  readonly bankArchived: boolean;
  readonly safeUrl: string | null;
  readonly hasDraft: boolean;
  readonly readOnly: boolean;
  readonly onFavorite: (value: boolean) => void;
  readonly tags?: TagAccess;
  readonly onTags?: (ids: readonly string[]) => void;
  readonly onEdit: (favorite: boolean) => void;
  /** Called only after the user confirms the single inline deletion warning. */
  readonly onDelete: (favorite: boolean) => void;
  readonly onClose: () => void;
  /** isPassword is true only for password fields; caller shows async success/failure notice. */
  readonly onCopy: (text: string, label: string, isPassword: boolean, source: HTMLButtonElement) => void;
  readonly i18n?: EntryLocaleSource;
}): DetailViewHandle {
  const t = entryTranslator(opts.i18n);
  const wrap = el("section", { className: "card entry-detail" });
  wrap.dataset.entryType = opts.entry.payload.entryType;
  const header = el("div", { className: "detail-heading" });
  const titleBox = el("div");
  titleBox.append(
    el("h2", { text: opts.entry.payload.title }),
    el("p", { className: "muted", text: localizedEntryType(opts.entry.payload.entryType, opts.i18n) }),
  );
  const star = el("button", { className: "icon-only entry-favorite" });
  star.type = "button";
  star.dataset.icon = "star";
  star.ariaLabel = star.title = t("favorite");
  star.disabled = opts.readOnly;
  let favorite = opts.entry.payload.favorite;
  const setFavorite = (value: boolean) => {
    favorite = value;
    star.setAttribute("aria-pressed", String(value));
  };
  setFavorite(favorite);
  star.addEventListener("click", () => opts.onFavorite(!favorite));

  const actions = el("div", { className: "entry-actions" });
  if (opts.safeUrl) {
    const openBtn = el("button", { text: t("openWebsite") });
    openBtn.dataset.icon = "open";
    openBtn.addEventListener("click", () => {
      window.open(opts.safeUrl!, "_blank", "noopener,noreferrer");
    });
    actions.append(openBtn);
  }
  const deleteWarn = el("div", { className: "conflict-banner entry-delete-warning" });
  deleteWarn.hidden = true;
  let deleting = false;
  let deleteButton: HTMLButtonElement | null = null;
  let deleteConfirm: HTMLButtonElement | null = null;
  if (!opts.readOnly) {
    const editBtn = el("button", { className: "primary", text: opts.hasDraft ? t("resumeDraft") : t("edit") });
    editBtn.addEventListener("click", () => { for (const fn of maskCallbacks) fn(); opts.onEdit(favorite); });
    const delBtn = el("button", { className: "danger", text: t("delete") });
    delBtn.dataset.icon = "trash";
    deleteButton = delBtn;
    delBtn.addEventListener("click", () => {
      deleteWarn.hidden = false;
    });
    actions.append(editBtn, delBtn);

    deleteWarn.append(el("p", { className: "banner-warn", text: t(opts.hasDraft ? "deleteDraftWarning" : "deleteWarning") }));
    const warnRow = el("div", { className: "row" });
    const confirmBtn = el("button", { className: "danger entry-delete-confirm", text: t(opts.hasDraft ? "deleteDraftConfirm" : "deleteConfirm") });
    deleteConfirm = confirmBtn;
    confirmBtn.type = "button";
    confirmBtn.addEventListener("click", () => {
      if (deleting) return;
      opts.onDelete(favorite);
    });
    const cancelBtn = el("button", { className: "entry-delete-cancel", text: t("cancel") });
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      deleteWarn.hidden = true;
    });
    warnRow.append(confirmBtn, cancelBtn);
    deleteWarn.append(warnRow);
  }
  const closeBtn = el("button", { text: t("close") });
  closeBtn.addEventListener("click", () => { for (const fn of maskCallbacks) fn(); opts.onClose(); });
  closeBtn.className = "screen-back";
  closeBtn.dataset.icon = "back";
  header.append(titleBox, star);
  wrap.append(closeBtn, header);
  const strip = opts.tags ? createTagStrip({
    ids: opts.entry.payload.tagIds ?? [], tags: opts.tags, removable: false, readOnly: opts.readOnly,
    onChange: ids => opts.onTags?.(ids), i18n: opts.i18n,
  }) : null;
  if (strip) wrap.append(strip.element);
  const card = opts.entry.payload.card;
  if (opts.entry.payload.entryType === "PaymentCard" && card) {
    const badge = el("div", { className: "card-preview" });
    const last = card.cardNumber.replace(/\D/g, "");
    const bank = el("span", { text: opts.bankName || (opts.i18n?.getLocale() === "ru" ? "Банковская карта" : "Payment card") });
    bank.dataset.icon = "PaymentCard";
    badge.append(bank, el("strong", { text: last.length >= 4 ? `••••  ${last.slice(-4)}` : "••••" }));
    wrap.append(badge);
  }
  if (!opts.readOnly) wrap.append(deleteWarn);

  const maskCallbacks: Array<() => void> = [];
  const history = passwordHistory(opts.entry.payload);
  const fields = extractDetailFields(opts.entry.payload, opts.bankName, opts.bankArchived, opts.i18n);
  const grid = el("div", { className: "detail-grid" });

  for (const f of fields) {
    if (!f.value && !(f.isPassword && history.length)) continue;
    const shown = f.display ?? f.value;
    const row = el("div", { className: "detail-row" });
    const labelEl = el("span", { className: "detail-label", text: f.label });
    const valEl = el(f.multiline ? "pre" : "code", { className: "detail-val", text: f.sensitive ? MASK : shown });
    const btnGroup = el("div", { className: "row detail-tools" });
    if (f.multiline) row.className += " multiline";
    if (f.isPassword || f.label === t("code") || f.label === t("seriesNumber")) row.className += " highlighted";

    if (f.sensitive && f.value) {
      let revealed = false;
      const revealBtn = el("button", { text: t("reveal") });
      revealBtn.dataset.icon = "eye";
      const hide = () => {
        revealed = false;
        revealBtn.dataset.icon = "eye";
        valEl.textContent = MASK;
        revealBtn.textContent = t("reveal");
      };
      maskCallbacks.push(hide);
      revealBtn.addEventListener("click", () => {
        if (revealed) {
          hide();
          for (const fn of maskCallbacks) fn();
        } else {
          revealed = true;
          valEl.textContent = shown;
          revealBtn.dataset.icon = "hide";
          revealBtn.textContent = t("hide");
        }
      });
      btnGroup.append(revealBtn);
    }

    if (f.copyable && f.value) {
      // Copy without revealing; visibility is independent.
      const copyBtn = el("button", { text: t("copy") });
      copyBtn.dataset.icon = "copy";
      copyBtn.addEventListener("click", () => opts.onCopy(f.value, f.label, f.isPassword === true, copyBtn));
      btnGroup.append(copyBtn);
    }

    if (f.isPassword && history.length) {
      const h = createHistory(history, opts.i18n);
      maskCallbacks.push(h.mask);
      btnGroup.append(h.element);
    }
    row.append(labelEl, valEl, btnGroup);
    grid.append(row);
  }
  wrap.append(grid, actions);

  return {
    element: wrap,
    setFavorite,
    setTagIds: ids => strip?.setIds(ids),
    refreshTags: () => strip?.refresh(),
    maskAllSecrets() {
      for (const fn of maskCallbacks) fn();
    },
    setDeleting(busy) {
      deleting = busy;
      if (deleteButton) deleteButton.disabled = busy;
      if (deleteConfirm) deleteConfirm.disabled = busy;
      wrap.setAttribute("aria-busy", busy ? "true" : "false");
    },
  };
}

export interface EntryEditorHandle {
  refreshTags(): void;
  setDraftStatus(status: "pending" | "saved" | "failed"): void;
  readonly element: HTMLElement;
  maskAllSecrets(): void;
  applyGeneratedPassword(password: string): void;
  showCardOcrSuggestion(suggestion: card_ocr_CardOcrSuggestion | null, note?: string): void;
  showCardOcrStatus?(status: "idle" | "running" | "ready" | "empty" | "failed" | "cancelled"): void;
  getCurrentDraft(): vault_domain_DraftPayload;
  /** Disable editing/saving while a save is actually pending; call with false to allow retry. */
  setSaving(busy: boolean, retry?: boolean): void;
}

export type EntryFieldKey = "title" | "password" | "code";

export interface EntryValidationError {
  readonly field: EntryFieldKey;
  readonly message: string;
}

export function validateEntryDraftFields(
  entry: vault_domain_VaultEntryPayload,
  i18n?: EntryLocaleSource,
): EntryValidationError[] {
  const t = entryTranslator(i18n);
  const errors: EntryValidationError[] = [];
  if (!entry.title.trim()) errors.push({ field: "title", message: t("errTitle") });
  if (entry.entryType === "Password" && !(entry.password?.password ?? "").trim()) {
    errors.push({ field: "password", message: t("errPassword") });
  }
  if (entry.entryType === "Code" && !(entry.code?.code ?? "").trim()) {
    errors.push({ field: "code", message: t("errCode") });
  }
  return errors;
}

/** Returns a localized validation message, or null when the draft may be saved. */
export function validateEntryDraft(
  entry: vault_domain_VaultEntryPayload,
  i18n?: EntryLocaleSource,
): string | null {
  return validateEntryDraftFields(entry, i18n)[0]?.message ?? null;
}

export function renderEntryEditor(opts: {
  readonly hasDraft?: boolean;
  readonly onKeepDraft?: () => void;
  readonly initialDraft: vault_domain_DraftPayload;
  readonly conflict: vault_domain_DraftConflictStatus;
  readonly selectableBanks: readonly vault_domain_BankChoice[];
  readonly tags?: TagAccess;
  readonly onDraftChanged: (draft: vault_domain_DraftPayload) => void;
  readonly onSaveNormal: (draft: vault_domain_DraftPayload) => void;
  readonly onSaveAnywayOutdated: (draft: vault_domain_DraftPayload, currentServerVersion: number) => void;
  readonly onReloadDiscardOutdated: (draftId: string, targetEntryId: string) => void;
  readonly onSaveAsNewDeleted: (draft: vault_domain_DraftPayload) => void;
  readonly onDiscardCancel: (draftId: string) => void;
  readonly onOpenPasswordGenerator: () => void;
  readonly onScanCardPhoto?: (file: File, sideHint: "front" | "back") => void;
  readonly onScanCardCamera?: (sideHint: "front" | "back") => void;
  readonly onDiscardCardOcr?: () => void;
  readonly i18n?: EntryLocaleSource;
}): EntryEditorHandle {
  const t = entryTranslator(opts.i18n);
  let draft: vault_domain_DraftPayload = structuredClone(opts.initialDraft);
  let saving = false;
  const maskers: Array<() => void> = [];
  const controls: Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement> = [];
  const track = <T extends HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement>(c: T): T => {
    controls.push(c);
    return c;
  };

  const wrap = el("section", { className: "card entry-editor" });
  const ru = opts.i18n?.getLocale() === "ru";
  const kind = draft.entry.entryType;
  wrap.dataset.entryType = kind;
  const titles = { WebsiteLogin: "Вход на сайт", PaymentCard: "Банковская карта", Password: "Новый пароль",
    Code: "Новый код", Passport: "Новый паспорт", SecureNote: "Защищённая заметка", SimpleNote: "Новая заметка" };
  const status = el("p", { className: "editor-status" });
  let edited = !!opts.hasDraft;
  const keep = el("button", { className: "primary", text: ru ? "Оставить черновик" : "Keep draft" });
  function setDraftStatus(value: "pending" | "saved" | "failed") {
    edited = true;
    keep.disabled = value !== "saved";
    status.dataset.state = value;
    status.textContent = value === "saved" ? (ru ? "Черновик на этом устройстве" : "Draft on this device")
      : value === "pending" ? (ru ? "Сохраняем черновик…" : "Saving draft…") : (ru ? "Черновик не обновлён" : "Draft not updated");
  }
  const typeLabel = localizedEntryType(draft.entry.entryType, opts.i18n);
  wrap.addEventListener("copy", (event) => event.preventDefault());
  wrap.addEventListener("cut", (event) => event.preventDefault());
  const heading = ru ? draft.targetEntryId ? "Изменить запись" : titles[kind] : t(draft.targetEntryId ? "editHeading" : "newHeading", { type: typeLabel });
  status.textContent = draft.targetEntryId ? typeLabel : kind === "Password" || kind === "Code"
    ? (ru ? `Название и ${kind === "Code" ? "код" : "пароль"} обязательны` : `Title and ${kind.toLowerCase()} are required`)
    : "";
  if (opts.hasDraft) setDraftStatus("saved");
  wrap.append(el("h2", { text: heading }), status);

  const errorEl = el("p", { className: "banner-warn form-error", text: "" });
  errorEl.hidden = true;
  type RegisteredField = {
    readonly input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
    readonly errorEl: HTMLElement;
    readonly errorId: string;
  };
  const fieldRegistry = new Map<EntryFieldKey, RegisteredField>();
  const fieldOrder: EntryFieldKey[] = [];
  let validationAttempted = false;

  const createFieldError = (key: EntryFieldKey, input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, pair?: "left" | "right"): HTMLElement => {
    const errorId = `entry-error-${key}`;
    const msgEl = el("p", { className: "field-error", text: "" });
    msgEl.id = errorId;
    msgEl.hidden = true;
    msgEl.setAttribute("role", "alert");
    if (pair) msgEl.dataset.pair = pair;
    fieldRegistry.set(key, { input, errorEl: msgEl, errorId });
    fieldOrder.push(key);
    return msgEl;
  };

  const applyFieldErrors = (scrollToFirst: boolean): EntryValidationError[] => {
    const errs = validateEntryDraftFields(draft.entry, opts.i18n);
    const byField = new Map<EntryFieldKey, string>();
    for (const e of errs) byField.set(e.field, e.message);

    for (const key of fieldOrder) {
      const reg = fieldRegistry.get(key);
      if (!reg) continue;
      const msg = byField.get(key);
      const prevDesc = (reg.input.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((id) => id && id !== reg.errorId);
      if (msg) {
        reg.errorEl.textContent = msg;
        reg.errorEl.hidden = false;
        reg.input.setAttribute("aria-invalid", "true");
        reg.input.setAttribute("aria-describedby", [...prevDesc, reg.errorId].join(" "));
        const parentExtras = reg.input.closest?.("details.editor-extras") as HTMLDetailsElement | null;
        if (parentExtras && scrollToFirst) parentExtras.open = true;
      } else {
        reg.errorEl.textContent = "";
        reg.errorEl.hidden = true;
        reg.input.removeAttribute("aria-invalid");
        if (prevDesc.length) reg.input.setAttribute("aria-describedby", prevDesc.join(" "));
        else reg.input.removeAttribute("aria-describedby");
      }
    }

    // Keep bottom form-error hidden for field-level errors (errors render inline under each field).
    errorEl.textContent = "";
    errorEl.hidden = true;

    if (scrollToFirst && errs.length > 0) {
      const firstKey = fieldOrder.find((k) => byField.has(k)) ?? errs[0].field;
      const target = fieldRegistry.get(firstKey)?.input;
      if (target) {
        const reduced =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView?.({
          behavior: reduced ? "auto" : "smooth",
          block: "center",
          inline: "nearest",
        });
        target.focus?.({ preventScroll: true });
      }
    }
    return errs;
  };

  /** Runs an action only when not already saving and the draft passes validation. */
  const guarded = (fn: () => void) => () => {
    if (saving) return;
    validationAttempted = true;
    const errs = applyFieldErrors(true);
    if (errs.length > 0) return;
    for (const mask of maskers) mask();
    fn();
  };

  // A25 / A26 Conflict banners
  if (opts.conflict.kind === "Outdated") {
    const curVer = opts.conflict.currentServerVersion;
    const banner = el("div", { className: "conflict-banner" });
    banner.append(el("p", { className: "banner-warn", text: t("outdatedBanner") }));
    const actRow = el("div", { className: "row" });
    const reloadBtn = track(el("button", { text: t("reloadDiscard") }));
    reloadBtn.addEventListener("click", () => {
      if (!saving && draft.targetEntryId) { for (const mask of maskers) mask(); opts.onReloadDiscardOutdated(draft.draftId, draft.targetEntryId); }
    });
    const forceBtn = track(el("button", { className: "primary", text: t("saveAnyway") }));
    forceBtn.addEventListener("click", guarded(() => opts.onSaveAnywayOutdated(draft, curVer)));
    actRow.append(reloadBtn, forceBtn);
    banner.append(actRow);
    wrap.append(banner);
  } else if (opts.conflict.kind === "Deleted") {
    const banner = el("div", { className: "conflict-banner" });
    banner.append(el("p", { className: "banner-warn", text: t("deletedBanner") }));
    const actRow = el("div", { className: "row" });
    const saveNewBtn = track(el("button", { className: "primary", text: t("saveAsNew") }));
    saveNewBtn.addEventListener("click", guarded(() => opts.onSaveAsNewDeleted(draft)));
    const discardBtn = track(el("button", { className: "danger", text: t("discard") }));
    discardBtn.addEventListener("click", () => {
      if (!saving) { for (const mask of maskers) mask(); opts.onDiscardCancel(draft.draftId); }
    });
    actRow.append(saveNewBtn, discardBtn);
    banner.append(actRow);
    wrap.append(banner);
  }

  const form = el("div", { className: "form-grid" });
  const secretInputs: HTMLInputElement[] = [];
  const history = passwordHistory(draft.entry);
  let activePasswordInput: HTMLInputElement | null = null;
  let cardBankSelect: HTMLSelectElement | null = null;
  let cardHolderInput: HTMLInputElement | null = null;
  let cardNumberInput: HTMLInputElement | null = null;
  let cardExpirationInput: HTMLInputElement | null = null;
  let ocrBannerEl: HTMLElement | null = null;
  let latestOcrSuggestion: card_ocr_CardOcrSuggestion | null = null;

  const emitChange = () => {
    draft = { ...draft, updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    if (validationAttempted) applyFieldErrors(false);
    opts.onDraftChanged(draft);
  };

  // Common fields: Title & Favorite
  const titleInput = track(el("input", { value: draft.entry.title }));
  titleInput.required = true;
  titleInput.addEventListener("input", () => {
    draft = { ...draft, entry: { ...draft.entry, title: titleInput.value } };
    emitChange();
  });

  const favLabel = el("label", { className: "checkbox-row" });
  const favCheck = track(el("input", { type: "checkbox" }));
  favCheck.checked = draft.entry.favorite;
  favCheck.addEventListener("change", () => {
    draft = { ...draft, entry: { ...draft.entry, favorite: favCheck.checked } };
    emitChange();
  });
  favLabel.append(favCheck, el("span", { text: t("favorite") }));
  titleInput.id = "entry-title";
  const titleLabel = el("label", { text: t("title") });
  titleLabel.htmlFor = titleInput.id;
  const examples = { WebsiteLogin: "Личная почта", PaymentCard: "Для покупок", Password: "Домашний Wi-Fi",
    Passport: "Мой загранпаспорт", Code: "Домофон", SimpleNote: "На выходные", SecureNote: "Инструкции" };
  titleInput.placeholder = ru ? `Например, ${examples[kind]}` : t("title");
  favLabel.dataset.icon = "star";
  form.append(titleLabel, titleInput, createFieldError("title", titleInput), favLabel);
  const extras = el("details", { className: "editor-extras" });
  const summary = el("summary", { text: ru ? "Дополнительно" : "More fields" });
  summary.append(el("small", { text: kind === "WebsiteLogin" ? (ru ? "Контактная почта и заметка" : "Contact email and notes")
    : kind === "PaymentCard" ? (ru ? "CVV/CVC, ПИН-код и заметка" : "CVV/CVC, PIN and notes")
    : (ru ? "Кем выдан, код и место рождения" : "Authority, code and birthplace") }));
  extras.append(summary);
  let target: HTMLElement = form;
  let fieldNumber = 0;

  const addTextField = (
    labelText: string,
    value: string,
    onChange: (v: string) => void,
    fieldOpts?: {
      sensitive?: boolean;
      multiline?: boolean;
      withGenerator?: boolean;
      required?: boolean;
      pair?: "left" | "right";
      errorKey?: EntryFieldKey;
      initialRawValue?: string;
      formatInput?: (
        rawValue: string,
        selectionStart: number | null,
        selectionEnd: number | null,
        opts?: { readonly inputType?: string },
      ) => CardNumberInputEdit;
    },
  ): HTMLInputElement | HTMLTextAreaElement => {
    const label = el("label", { text: labelText });
    label.htmlFor = `entry-field-${++fieldNumber}`;
    if (fieldOpts?.pair) label.dataset.pair = fieldOpts.pair;
    target.append(label);
    if (fieldOpts?.multiline) {
      const ta = track(document.createElement("textarea"));
      ta.id = label.htmlFor;
      ta.rows = kind.endsWith("Note") ? 11 : 4;
      ta.value = value;
      ta.addEventListener("input", () => {
        onChange(ta.value);
        emitChange();
      });
      if (!fieldOpts.sensitive) {
        target.append(ta);
        return ta;
      }
      // Secure multiline text: masked until explicit Reveal (CSS hook class).
      const row = el("div", { className: "row" });
      const toggleBtn = track(el("button", { text: t("reveal") }));
      toggleBtn.type = "button";
      toggleBtn.className = "icon-only field-eye";
      toggleBtn.dataset.icon = "eye";
      const setMasked = (masked: boolean) => {
        ta.className = masked ? "secure-text-masked" : "";
        ta.style.setProperty?.("-webkit-text-security", masked ? "disc" : "none");
        toggleBtn.dataset.icon = masked ? "eye" : "hide";
        toggleBtn.textContent = masked ? t("reveal") : t("hide");
      };
      setMasked(true);
      maskers.push(() => setMasked(true));
      toggleBtn.addEventListener("click", () => setMasked(!ta.className.includes("secure-text-masked")));
      row.append(ta, toggleBtn);
      target.append(row);
      return ta;
    }
    const row = el("div", { className: "row" });
    const inp = track(el("input", { type: fieldOpts?.sensitive ? "password" : "text", value }));
    if (fieldOpts?.pair) row.dataset.pair = fieldOpts.pair;
    inp.id = label.htmlFor;
    if (fieldOpts?.required) inp.required = true;
    let lastReportedValue = fieldOpts?.initialRawValue ?? value;
    inp.addEventListener("input", (ev) => {
      if (fieldOpts?.formatInput) {
        const raw = inp.value;
        const selStart = typeof inp.selectionStart === "number" ? inp.selectionStart : null;
        const selEnd = typeof inp.selectionEnd === "number" ? inp.selectionEnd : null;
        const inputType = typeof (ev as InputEvent)?.inputType === "string" ? (ev as InputEvent).inputType : undefined;
        const next = fieldOpts.formatInput(raw, selStart, selEnd, { inputType });
        if (inp.value !== next.value) inp.value = next.value;
        if (
          typeof document !== "undefined" &&
          document.activeElement === inp &&
          typeof inp.setSelectionRange === "function" &&
          next.selectionStart !== null &&
          next.selectionEnd !== null &&
          (raw !== next.value || next.selectionStart !== selStart || next.selectionEnd !== selEnd)
        ) {
          inp.setSelectionRange(next.selectionStart, next.selectionEnd);
        }
        if (next.value !== lastReportedValue) {
          lastReportedValue = next.value;
          onChange(next.value);
          emitChange();
        }
        return;
      }
      onChange(inp.value);
      emitChange();
    });
    row.append(inp);
    if (fieldOpts?.sensitive) {
      secretInputs.push(inp);
      const toggleBtn = track(el("button", { text: t("reveal") }));
      toggleBtn.type = "button";
      toggleBtn.className = "icon-only field-eye";
      toggleBtn.dataset.icon = "eye";
      toggleBtn.addEventListener("click", () => {
        const showing = inp.type === "text";
        inp.type = showing ? "password" : "text";
        toggleBtn.dataset.icon = showing ? "eye" : "hide";
        toggleBtn.textContent = showing ? t("reveal") : t("hide");
        if (showing) for (const mask of maskers) mask();
      });
      maskers.push(() => {
        inp.type = "password";
        toggleBtn.dataset.icon = "eye";
        toggleBtn.textContent = t("reveal");
      });
      row.append(toggleBtn);
    }
    if (fieldOpts?.withGenerator) {
      activePasswordInput = inp;
      const genBtn = track(el("button", { text: t("generate") }));
      genBtn.className = "generate-link";
      genBtn.dataset.icon = "key";
      genBtn.type = "button";
      genBtn.addEventListener("click", () => {
        if (!saving) opts.onOpenPasswordGenerator();
      });
      row.append(genBtn);
      if (history.length) {
        const h = createHistory(history, opts.i18n);
        maskers.push(h.mask);
        row.append(h.element);
      }
    }
    target.append(row);
    if (fieldOpts?.errorKey) {
      target.append(createFieldError(fieldOpts.errorKey, inp, fieldOpts.pair));
    }
    return inp;
  };

  switch (draft.entry.entryType) {
    case "WebsiteLogin": {
      const w = draft.entry.website ?? { url: "", username: "", email: "", password: "", notes: "" };
      const update = (patch: Partial<typeof w>) => {
        draft = { ...draft, entry: { ...draft.entry, website: { ...(draft.entry.website ?? w), ...patch } } };
      };
      const address = addTextField(t("url"), w.url, (url) => update({ url }));
      address.placeholder = "https://";
      const suggest = el("button", { className: "text-action domain-suggestion" });
      suggest.hidden = true;
      const updateSuggestion = () => {
        let host = "";
        try {
          const parsed = new URL(address.value.includes("://") ? address.value : "https://" + address.value);
          if (/^https?:$/.test(parsed.protocol)) host = parsed.hostname;
        } catch { /* Wait for a complete address. */ }
        suggest.hidden = !host || !!titleInput.value.trim();
        suggest.textContent = (ru ? "Взять " : "Use ") + host;
        suggest.onclick = () => { if (!saving && !suggest.hidden) { titleInput.value = host; titleInput.dispatchEvent(new Event("input")); } };
      };
      address.addEventListener("input", updateSuggestion);
      titleInput.addEventListener("input", updateSuggestion);
      updateSuggestion();
      form.append(suggest);
      addTextField(t("username"), w.username, (username) => update({ username }));
      addTextField(t("password"), w.password, (password) => update({ password }), {
        sensitive: true,
        withGenerator: true,
      });
      target = extras;
      addTextField(t("email"), w.email, (email) => update({ email }));
      addTextField(t("notes"), w.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "PaymentCard": {
      const c = draft.entry.card ?? {
        bankId: null,
        cardholder: "",
        cardNumber: "",
        expiration: "",
        cvv: "",
        pin: "",
        notes: "",
      };
      const update = (patch: Partial<typeof c>) => {
        draft = { ...draft, entry: { ...draft.entry, card: { ...(draft.entry.card ?? c), ...patch } } };
      };

      // Offline card OCR (front/back photo or camera; CVV/PIN strictly manual)
      if (opts.onScanCardPhoto || opts.onScanCardCamera) {
        const ocrBox = el("details", { className: "card-scan" });
        const scan = el("summary", { text: t("ocrTitle") });
        scan.dataset.icon = "scan";
        ocrBox.append(scan, el("p", { className: "muted", text: t("ocrNote") }));
        const ocrRow = el("div", { className: "row" });
        const sideSelect = track(document.createElement("select"));
        sideSelect.ariaLabel = t("cardSide");
        for (const [val, label] of [
          ["front", t("frontSide")],
          ["back", t("backSide")],
        ] as const) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = label;
          sideSelect.append(opt);
        }
        if (!sideSelect.value) sideSelect.value = "front";
        ocrRow.append(sideSelect);

        if (opts.onScanCardPhoto) {
          const photoInput = track(document.createElement("input"));
          photoInput.type = "file";
          photoInput.accept = "image/*";
          photoInput.className = "card-ocr-file-input";
          photoInput.addEventListener("change", () => {
            const file = photoInput.files?.[0];
            photoInput.value = "";
            if (file) opts.onScanCardPhoto!(file, sideSelect.value as "front" | "back");
          });
          ocrRow.append(photoInput);
        }
        if (opts.onScanCardCamera) {
          const camBtn = track(el("button", { text: t("scanCamera") }));
          camBtn.type = "button";
          camBtn.addEventListener("click", () => opts.onScanCardCamera!(sideSelect.value as "front" | "back"));
          ocrRow.append(camBtn);
        }
        ocrBox.append(ocrRow);

        ocrBannerEl = el("div", { className: "ocr-suggestion-banner" });
        ocrBannerEl.hidden = true;
        ocrBox.append(ocrBannerEl);
        form.append(ocrBox);
      }

      const bankLabel = el("label", { text: t("bank") });
      bankLabel.htmlFor = "entry-bank";
      bankLabel.dataset.pair = "right";
      const sel = track(document.createElement("select"));
      cardBankSelect = sel;
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = t("noBank");
      sel.append(noneOpt);
      if (c.bankId && !opts.selectableBanks.some(b => b.bankId === c.bankId)) {
        const missing = document.createElement("option");
        missing.value = c.bankId;
        missing.textContent = t("bankUnavailable");
        missing.disabled = true;
        sel.append(missing);
      }
      for (const b of opts.selectableBanks) {
        const optEl = document.createElement("option");
        optEl.value = b.bankId;
        optEl.textContent = b.archived ? `${b.name} ${t("archivedSuffix")}` : b.name;
        sel.append(optEl);
      }
      sel.value = c.bankId ?? "";
      sel.addEventListener("change", () => {
        update({ bankId: sel.value || null });
        emitChange();
      });
      sel.id = "entry-bank";
      sel.dataset.pair = "right";
      cardNumberInput = addTextField(t("cardNumber"), formatCardNumber(c.cardNumber), (cardNumber) => update({ cardNumber }), {
        sensitive: true,
        initialRawValue: c.cardNumber,
        formatInput: formatCardNumberInput,
      }) as HTMLInputElement;
      cardNumberInput.placeholder = ru ? "Номер или 4 цифры" : "Number or last 4 digits";
      cardNumberInput.inputMode = "numeric";
      cardNumberInput.autocomplete = "off";
      cardNumberInput.spellcheck = false;
      cardNumberInput.setAttribute("autocorrect", "off");
      cardNumberInput.setAttribute("autocapitalize", "none");
      cardExpirationInput = addTextField(ru ? "Срок действия" : t("expirationMmYy"), c.expiration,
        (expiration) => update({ expiration }), { pair: "left" }) as HTMLInputElement;
      cardExpirationInput.placeholder = ru ? "ММ / ГГ" : "MM / YY";
      form.append(bankLabel, sel);
      cardHolderInput = addTextField(ru ? "Имя на карте" : t("cardholder"), c.cardholder,
        (cardholder) => update({ cardholder })) as HTMLInputElement;
      cardHolderInput.placeholder = ru ? "Как на карте" : "As printed on the card";
      target = extras;
      addTextField(t("cvv"), c.cvv, (cvv) => update({ cvv }), { sensitive: true });
      addTextField(t("pin"), c.pin, (pin) => update({ pin }), { sensitive: true });
      addTextField(t("notes"), c.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "Password": {
      const p = draft.entry.password ?? { username: "", password: "", notes: "" };
      const update = (patch: Partial<typeof p>) => {
        draft = { ...draft, entry: { ...draft.entry, password: { ...(draft.entry.password ?? p), ...patch } } };
      };
      addTextField(t("password"), p.password, (password) => update({ password }), {
        sensitive: true,
        withGenerator: true,
        required: true,
        errorKey: "password",
      });
      addTextField(t("usernameOptional"), p.username, (username) => update({ username }));
      addTextField(t("notes"), p.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "SecureNote": {
      const sn = draft.entry.secureNote ?? { body: "" };
      addTextField(
        t("secureNote"),
        sn.body,
        (body) => {
          draft = { ...draft, entry: { ...draft.entry, secureNote: { body } } };
        },
        { multiline: true, sensitive: true },
      );
      break;
    }
    case "Code": {
      const cd = draft.entry.code ?? { code: "", notes: "" };
      const update = (patch: Partial<typeof cd>) => {
        draft = { ...draft, entry: { ...draft.entry, code: { ...(draft.entry.code ?? cd), ...patch } } };
      };
      addTextField(t("code"), cd.code, (code) => update({ code }), { sensitive: true, required: true, errorKey: "code" });
      addTextField(t("notes"), cd.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "Passport": {
      const pp = draft.entry.passport ?? {
        number: "",
        passportType: "",
        issuingCountry: "",
        issuingAuthority: "",
        issuingAuthorityCode: "",
        issueDate: "",
        expirationDate: "",
        placeOfBirth: "",
      };
      const update = (patch: Partial<typeof pp>) => {
        draft = { ...draft, entry: { ...draft.entry, passport: { ...(draft.entry.passport ?? pp), ...patch } } };
      };
      // Stored in the existing `number` field unchanged (no migration).
      addTextField(t("seriesNumber"), pp.number, (number) => update({ number })).placeholder = ru ? "00 00 000000" : "";
      addTextField(t("passportType"), pp.passportType, (passportType) => update({ passportType }));
      addTextField(t("issuingCountry"), pp.issuingCountry, (issuingCountry) => update({ issuingCountry }));
      addTextField(t("issueDate"), pp.issueDate, (issueDate) => update({ issueDate }), { pair: "left" });
      addTextField(t("expirationDate"), pp.expirationDate, (expirationDate) => update({ expirationDate }), { pair: "right" });
      target = extras;
      addTextField(t("issuingAuthority"), pp.issuingAuthority, (issuingAuthority) => update({ issuingAuthority }));
      addTextField(t("authorityCode"), pp.issuingAuthorityCode, (issuingAuthorityCode) =>
        update({ issuingAuthorityCode }),
      );
      addTextField(t("placeOfBirth"), pp.placeOfBirth, (placeOfBirth) => update({ placeOfBirth }));
      break;
    }
    case "SimpleNote": {
      const n = draft.entry.simpleNote ?? { body: "" };
      addTextField(
        t("note"),
        n.body,
        (body) => {
          draft = { ...draft, entry: { ...draft.entry, simpleNote: { body } } };
        },
        { multiline: true },
      );
      break;
    }
  }

  const strip = opts.tags ? createTagStrip({
    ids: draft.entry.tagIds ?? [], tags: opts.tags, removable: true, readOnly: false,
    onChange: tagIds => {
      if (saving) return;
      draft = { ...draft, entry: { ...draft.entry, tagIds } };
      strip?.setIds(tagIds);
      emitChange();
    },
    i18n: opts.i18n,
  }) : null;
  if (strip) {
    const field = el("div", { className: "tag-field" });
    field.append(el("span", { text: ru ? "Метки" : "Tags" }), strip.element);
    form.append(field);
  }
  if (extras.children.length > 1) form.append(extras);
  wrap.append(form, errorEl);

  const saveLabel = ru ? draft.targetEntryId ? "Сохранить изменения" : kind === "PaymentCard" ? "Сохранить карту"
    : kind.endsWith("Note") ? "Сохранить заметку" : "Сохранить запись" : t("save");
  const footer = el("div", { className: "editor-dock" });
  let saveBtn: HTMLButtonElement | null = null;
  // A26: NEVER offer normal overwrite Save when original entry was deleted!
  if (opts.conflict.kind !== "Deleted") {
    saveBtn = track(el("button", { className: "primary", text: saveLabel }));
    saveBtn.addEventListener(
      "click",
      guarded(() => {
        if (opts.conflict.kind === "Outdated") {
          opts.onSaveAnywayOutdated(draft, opts.conflict.currentServerVersion);
        } else {
          opts.onSaveNormal(draft);
        }
      }),
    );
    footer.append(saveBtn);
  }
  const cancelBtn = track(el("button", { className: "screen-back", text: ru ? "Назад" : t("cancelEdit") }));
  cancelBtn.dataset.icon = "back";
  const leave = document.createElement("dialog");
  leave.className = "modal-dialog leave-draft";
  leave.setAttribute("aria-labelledby", "leave-draft-title");
  const prompt = el("h2", { text: ru ? "Оставить черновик?" : "Keep this draft?" });
  prompt.id = "leave-draft-title";
  const resume = el("button", { text: ru ? "Продолжить заполнение" : "Continue editing" });
  const discard = el("button", { className: "danger", text: ru ? "Удалить черновик" : "Discard draft" });
  leave.append(prompt, el("p", { text: ru
    ? "Продолжить можно только на этом устройстве. Черновик не попадёт в синхронизацию и резервную копию."
    : "Drafts stay on this device. They are not synced or backed up." }), keep, resume, discard);
  resume.onclick = () => leave.close();
  keep.onclick = () => { if (!saving && !keep.disabled) { leave.close(); opts.onKeepDraft?.(); } };
  discard.onclick = () => { if (!saving) { leave.close(); opts.onDiscardCancel(draft.draftId); } };
  cancelBtn.addEventListener("click", () => {
    if (saving) return;
    for (const mask of maskers) mask();
    if (edited && opts.onKeepDraft) leave.showModal();
    else opts.onDiscardCancel(draft.draftId);
  });
  wrap.prepend(cancelBtn);
  wrap.append(leave);
  wrap.append(footer);

  const renderOcrSuggestionBanner = (suggestion: card_ocr_CardOcrSuggestion | null, note?: string) => {
    latestOcrSuggestion = suggestion;
    if (!ocrBannerEl) return;
    if (!suggestion) {
      ocrBannerEl.replaceChildren();
      ocrBannerEl.hidden = true;
      return;
    }
    ocrBannerEl.hidden = false;
    ocrBannerEl.replaceChildren();
    const parts: string[] = [];
    if (suggestion.bankNameHint) parts.push(`${t("bank")}: ${suggestion.bankNameHint}`);
    if (suggestion.cardholder) parts.push(`${t("cardholder")}: ${suggestion.cardholder}`);
    if (suggestion.cardNumber) {
      const digits = suggestion.cardNumber.replace(/\D/g, "");
      parts.push(`${t("cardNumber")}: •••• ${(digits.length >= 4 ? digits : suggestion.cardNumber).slice(-4)}`);
    }
    if (suggestion.expiration) parts.push(`${t("expiration")}: ${suggestion.expiration}`);

    ocrBannerEl.append(
      el("p", {
        className: "muted",
        text:
          parts.length > 0
            ? `${t("ocrSuggestions", { parts: parts.join(" · ") })}${note ? ` (${note})` : ""}`
            : t("ocrNone"),
      }),
    );

    const actRow = el("div", { className: "row" });
    if (parts.length > 0) {
      const applyBtn = el("button", { className: "primary", text: t("applySuggestions") });
      applyBtn.type = "button";
      applyBtn.addEventListener("click", () => {
        const s = latestOcrSuggestion;
        if (!s || saving) return;
        // Apply ONLY recognized non-empty suggestions into editable fields WITHOUT saving; never CVV/PIN.
        if (s.bankId && cardBankSelect) {
          cardBankSelect.value = s.bankId;
          cardBankSelect.dispatchEvent(new Event("change"));
        }
        if (s.cardholder && cardHolderInput) {
          cardHolderInput.value = s.cardholder;
          cardHolderInput.dispatchEvent(new Event("input"));
        }
        if (s.cardNumber && cardNumberInput) {
          cardNumberInput.value = s.cardNumber;
          cardNumberInput.dispatchEvent(new Event("input"));
        }
        if (s.expiration && cardExpirationInput) {
          cardExpirationInput.value = s.expiration;
          cardExpirationInput.dispatchEvent(new Event("input"));
        }
        renderOcrSuggestionBanner(null);
        opts.onDiscardCardOcr?.();
      });
      actRow.append(applyBtn);
    }
    const discardBtn = el("button", { text: t("discardSuggestions") });
    discardBtn.type = "button";
    discardBtn.addEventListener("click", () => {
      renderOcrSuggestionBanner(null);
      opts.onDiscardCardOcr?.();
    });
    actRow.append(discardBtn);
    ocrBannerEl.append(actRow);
  };

  return {
    element: wrap,
    setDraftStatus,
    refreshTags: () => strip?.refresh(),
    maskAllSecrets() {
      for (const m of maskers) m();
      renderOcrSuggestionBanner(null);
    },
    applyGeneratedPassword(password: string) {
      // Fills the editable password field WITHOUT saving the entry.
      if (activePasswordInput && !saving) {
        activePasswordInput.value = password;
        activePasswordInput.dispatchEvent(new Event("input"));
      }
    },
    showCardOcrSuggestion(suggestion, note) {
      if (ocrBannerEl) ocrBannerEl.removeAttribute("role");
      renderOcrSuggestionBanner(suggestion, note);
    },
    showCardOcrStatus(status) {
      if (!ocrBannerEl) return;
      if (status === "running") {
        ocrBannerEl.hidden = false;
        ocrBannerEl.setAttribute("role", "status");
        ocrBannerEl.replaceChildren(el("p", { className: "muted", text: t("ocrScanning") }));
      } else if (status === "failed") {
        // Keep any surviving opposite-side suggestion & its Apply button visible alongside the error.
        if (latestOcrSuggestion) {
          renderOcrSuggestionBanner(latestOcrSuggestion);
        } else {
          ocrBannerEl.replaceChildren();
        }
        ocrBannerEl.hidden = false;
        ocrBannerEl.setAttribute("role", "alert");
        const err = el("p", { className: "muted", text: t("ocrFailed") });
        ocrBannerEl.prepend(err);
      } else if (status === "cancelled" || status === "idle") {
        ocrBannerEl.removeAttribute("role");
        renderOcrSuggestionBanner(null);
      } else {
        ocrBannerEl.removeAttribute("role");
      }
    },
    getCurrentDraft() {
      return draft;
    },
    setSaving(busy: boolean, retry = false) {
      saving = busy;
      for (const c of controls) c.disabled = busy;
      strip?.setDisabled(busy);
      wrap.setAttribute("aria-busy", busy ? "true" : "false");
      if (saveBtn) saveBtn.textContent = busy ? t("saving") : retry ? t("retrySave") : saveLabel;
    },
  };
}

export interface PasswordGeneratorDialogHandle {
  readonly dialog: HTMLDialogElement;
  open(): void;
  closeAndDiscard(): void;
  showResult(res: { readonly ok: boolean; readonly generated?: crypto_format_GeneratedPassword; readonly code?: string }): void;
}

export function createPasswordGeneratorDialog(opts: {
  readonly i18n?: EntryLocaleSource;
  readonly onGenerate: (options: crypto_format_PasswordGenOptions) => void;
  readonly onUse: (password: string) => void;
  readonly onClearPreview: () => void;
}): PasswordGeneratorDialogHandle {
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog generator";
  const ru = () => opts.i18n?.getLocale() === "ru";

  const title = el("h3", { text: "Offline Password Generator" });
  const candidateEl = el("code", { className: "gen-candidate", text: "" });
  const errEl = el("p", { className: "banner-warn", text: "" });

  // 5-segment strength meter
  const meterWrap = el("div", { className: "strength-meter" });
  const segments: HTMLElement[] = [];
  for (let i = 0; i < 5; i++) {
    const seg = el("span", { className: "strength-seg" });
    segments.push(seg);
    meterWrap.append(seg);
  }
  const ratingEl = el("span", { className: "muted", text: "" });

  // Length control (default 15)
  const lenRow = el("div", { className: "row" });
  const lenLabel = el("label", { text: "Length: 15" });
  const lenRange = el("input", { type: "range", value: "15" });
  lenRange.min = "4";
  lenRange.max = "64";
  const lenNum = el("input", { type: "number", value: "15" });
  lenNum.min = "4";
  lenNum.max = "128";
  lenRow.append(lenLabel, lenRange, lenNum);

  const mkToggle = (text: string, checked: boolean) => {
    const lbl = el("label", { className: "checkbox-row" });
    const chk = el("input", { type: "checkbox" });
    chk.checked = checked;
    lbl.append(chk, el("span", { text }));
    return { lbl, chk };
  };

  // All switches ON by default matching reference design
  const lowerT = mkToggle("Lowercase (a–z)", true);
  const upperT = mkToggle("Uppercase (A–Z)", true);
  const digitT = mkToggle("Digits (0–9)", true);
  const symT = mkToggle("Symbols (!@#$%)", true);
  const lookT = mkToggle("Exclude lookalikes (1, l, I, 0, O)", true);

  let currentCandidate = "";

  const currentOptions = (): crypto_format_PasswordGenOptions => ({
    length: Number(lenNum.value) || 15,
    includeLower: lowerT.chk.checked,
    includeUpper: upperT.chk.checked,
    includeDigits: digitT.chk.checked,
    includeSymbols: symT.chk.checked,
    excludeLookalikes: lookT.chk.checked,
  });

  const triggerGen = () => {
    useBtn.disabled = true;
    opts.onGenerate(currentOptions());
  };

  lenRange.addEventListener("input", () => {
    lenNum.value = lenRange.value;
    lenLabel.textContent = ru() ? "Длина" : "Length";
    triggerGen();
  });
  lenNum.addEventListener("input", () => {
    lenRange.value = String(Math.min(64, Math.max(4, Number(lenNum.value) || 15)));
    lenLabel.textContent = ru() ? "Длина" : "Length";
    triggerGen();
  });
  for (const t of [lowerT, upperT, digitT, symT, lookT]) {
    t.chk.addEventListener("change", triggerGen);
  }

  const btnRow = el("div", { className: "row" });
  const genBtn = el("button", { text: "Generate" });
  const useBtn = el("button", { className: "primary", text: "Use" });
  const cancelBtn = el("button", { text: "Cancel" });
  genBtn.addEventListener("click", triggerGen);
  useBtn.addEventListener("click", () => {
    if (currentCandidate) {
      const val = currentCandidate;
      handle.closeAndDiscard();
      opts.onUse(val);
    }
  });
  cancelBtn.addEventListener("click", () => handle.closeAndDiscard());
  const toggle = el("button", { className: "icon-only" });
  genBtn.className = "icon-only";
  genBtn.dataset.icon = "sync";
  let visible = false;
  function updatePreview() {
    candidateEl.textContent = visible ? currentCandidate : currentCandidate ? MASK : "";
    toggle.dataset.icon = visible ? "hide" : "eye";
    toggle.ariaLabel = visible ? (ru() ? "Скрыть" : "Hide") : (ru() ? "Показать" : "Reveal");
  }
  toggle.onclick = () => { visible = !visible; updatePreview(); };
  const preview = el("div", { className: "gen-preview" });
  preview.append(candidateEl, toggle, genBtn);
  const note = el("p", { className: "muted" });
  const tip = el("p", { className: "muted" });
  btnRow.append(useBtn);
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); handle.closeAndDiscard(); });

  dialog.append(
    cancelBtn,
    title,
    tip,
    preview,
    meterWrap,
    ratingEl,
    errEl,
    lenRow,
    lowerT.lbl,
    upperT.lbl,
    digitT.lbl,
    symT.lbl,
    lookT.lbl,
    note,
    btnRow,
  );

  const handle: PasswordGeneratorDialogHandle = {
    dialog,
    open() {
      title.textContent = ru() ? "Генератор паролей" : "Password generator";
      lenLabel.textContent = ru() ? "Длина" : "Length";
      lenRange.ariaLabel = lenNum.ariaLabel = lenLabel.textContent;
      cancelBtn.textContent = ru() ? "Отмена" : "Cancel";
      useBtn.textContent = ru() ? "Использовать" : "Use";
      genBtn.ariaLabel = ru() ? "Сгенерировать другой" : "Generate another";
      note.textContent = ru() ? "Пароль появится в поле записи. Сохраните запись, чтобы оставить его." : "This fills the password field. Save the entry to keep it.";
      tip.textContent = ru() ? "Только здесь · Интернет не нужен" : "On this device · Works offline";
      const labels = ru() ? ["Строчные буквы · a–z", "Заглавные буквы · A–Z", "Цифры · 0–9", "Спецсимволы · !@#", "Без похожих знаков"]
        : ["Lowercase · a–z", "Uppercase · A–Z", "Digits · 0–9", "Symbols · !@#", "Exclude lookalikes"];
      [lowerT, upperT, digitT, symT, lookT].forEach((item, index) => { item.lbl.children[1].textContent = labels[index]; });
      visible = false;
      currentCandidate = "";
      updatePreview();
      candidateEl.textContent = "";
      errEl.textContent = "";
      useBtn.hidden = true;
      if (!dialog.open) dialog.showModal();
      triggerGen();
    },
    closeAndDiscard() {
      currentCandidate = "";
      candidateEl.textContent = "";
      errEl.textContent = "";
      ratingEl.textContent = "";
      useBtn.hidden = true;
      for (const s of segments) s.dataset.active = "false";
      opts.onClearPreview();
      if (dialog.open) dialog.close();
    },
    showResult(res) {
      if (!res.ok || !res.generated) {
        currentCandidate = "";
        candidateEl.textContent = "";
        errEl.textContent = ru() ? "Проверьте длину и набор символов." : "Check length and character sets.";
        ratingEl.textContent = "";
        for (const s of segments) s.dataset.active = "false";
        useBtn.hidden = true;
        return;
      }
      errEl.textContent = "";
      useBtn.hidden = false;
      currentCandidate = res.generated.password;
      visible = false;
      updatePreview();
      useBtn.disabled = false;
      ratingEl.textContent = ru() ? ["Слабый", "Слабый", "Средний", "Хороший", "Надёжный", "Очень надёжный"][res.generated.strengthScore] ?? ""
        : res.generated.strengthRating.replaceAll("_", " ");
      for (let i = 0; i < 5; i++) {
        segments[i].dataset.active = i < res.generated.strengthScore ? "true" : "false";
      }
    },
  };
  return handle;
}

export function renderBankManagerPanel(opts: {
  readonly banks: readonly vault_domain_IndexedBank[];
  readonly readOnly: boolean;
  readonly onSaveBank: (bankId: string | null, name: string, archived: boolean) => void;
  readonly onDeleteBank?: (bankId: string, expectedChangeSeq: number) => void;
  readonly onClose: () => void;
  readonly i18n?: EntryLocaleSource;
}): HTMLElement {
  const t = entryTranslator(opts.i18n);
  const wrap = el("section", { className: "card bank-directory" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: t("banksTitle") }));
  const closeBtn = el("button", { text: t("close") });
  closeBtn.addEventListener("click", opts.onClose);
  closeBtn.className = "screen-back";
  closeBtn.dataset.icon = "back";
  wrap.append(closeBtn, top);

  if (!opts.readOnly) {
    const addRow = el("div", { className: "row" });
    const nameInput = el("input", { placeholder: t("bankNamePlaceholder") });
    nameInput.ariaLabel = t("bankNamePlaceholder");
    const addBtn = el("button", { className: "primary", text: t("addBank") });
    addBtn.addEventListener("click", () => {
      if (!nameInput.value.trim()) return;
      opts.onSaveBank(null, nameInput.value.trim(), false);
    });
    addRow.append(nameInput, addBtn);
    wrap.append(addRow);
  }

  const list = el("ul", { className: "list" });
  for (const b of opts.banks) {
    const li = el("li", { className: "row space-between" });
    const nameInput = el("input", { value: b.payload.name });
    nameInput.ariaLabel = t("bankNamePlaceholder");
    nameInput.disabled = opts.readOnly;
    const controls = el("div", { className: "row" });
    if (!opts.readOnly) {
      const renameBtn = el("button", { text: t("rename") });
      renameBtn.addEventListener("click", () => {
        if (!nameInput.value.trim()) return;
        opts.onSaveBank(b.bankId, nameInput.value.trim(), b.payload.archived);
      });
      renameBtn.dataset.icon = "edit";
      controls.append(renameBtn);
      if (opts.onDeleteBank) {
        const warning = el("div", { className: "bank-delete-warning" });
        warning.hidden = true;
        const del = el("button", { className: "bank-delete", text: t("delete") });
        del.dataset.icon = "trash";
        del.type = "button";
        del.addEventListener("click", () => { warning.hidden = false; });
        const confirm = el("button", { className: "bank-delete-confirm danger", text: t("bankDeleteConfirm") });
        confirm.type = "button";
        confirm.addEventListener("click", () => { warning.hidden = true; opts.onDeleteBank?.(b.bankId, b.changeSeq); });
        const cancel = el("button", { className: "bank-delete-cancel", text: t("cancel") });
        cancel.type = "button";
        cancel.addEventListener("click", () => { warning.hidden = true; });
        warning.append(el("p", { text: t("bankDeleteWarning") }), cancel, confirm);
        controls.append(del, warning);
      }
    }
    const badge = el("span", { className: "muted", text: b.payload.archived ? t("archived") : t("active") });
    li.append(opts.readOnly ? el("span", { text: b.payload.name }) : nameInput, badge, controls);
    list.append(li);
  }
  wrap.append(list);
  return wrap;
}
