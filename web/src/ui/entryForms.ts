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
  vault_domain_VaultEntryPayload,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";

/**
 * Thin DOM helpers for all 7 vault entry types, masked detail view with Copy/Reveal,
 * offline CSPRNG Password Generator dialog, A16 Bank Manager, and A25/A26 conflict banners.
 * Never uses innerHTML with untrusted user data; all validation & crypto stay in AK0 WASM.
 */

export const ENTRY_TYPES: readonly { readonly id: vault_domain_EntryType; readonly label: string }[] = [
  { id: "WebsiteLogin", label: "Website login" },
  { id: "PaymentCard", label: "Payment card" },
  { id: "Password", label: "Password" },
  { id: "SecureNote", label: "Secure note" },
  { id: "Code", label: "Code" },
  { id: "Passport", label: "Passport" },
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
}

export function extractDetailFields(
  entry: vault_domain_VaultEntryPayload,
  bankName: string | null,
  bankArchived: boolean,
): readonly DetailFieldSpec[] {
  switch (entry.entryType) {
    case "WebsiteLogin": {
      const w = entry.website;
      if (!w) return [];
      return [
        { label: "URL", value: w.url, sensitive: false, copyable: true },
        { label: "Username", value: w.username, sensitive: false, copyable: true },
        { label: "Email", value: w.email, sensitive: false, copyable: true },
        { label: "Password", value: w.password, sensitive: true, copyable: true },
        { label: "Notes", value: w.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "PaymentCard": {
      const c = entry.card;
      if (!c) return [];
      const bankLabel = bankName ? (bankArchived ? `${bankName} (Archived)` : bankName) : "";
      return [
        { label: "Bank", value: bankLabel, sensitive: false, copyable: false },
        { label: "Cardholder", value: c.cardholder, sensitive: false, copyable: true },
        { label: "Card number", value: c.cardNumber, sensitive: true, copyable: true },
        { label: "Expiration", value: c.expiration, sensitive: false, copyable: true },
        { label: "CVV", value: c.cvv, sensitive: true, copyable: true },
        { label: "PIN", value: c.pin, sensitive: true, copyable: true },
        { label: "Notes", value: c.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "Password": {
      const p = entry.password;
      if (!p) return [];
      return [
        { label: "Username", value: p.username, sensitive: false, copyable: true },
        { label: "Password", value: p.password, sensitive: true, copyable: true },
        { label: "Notes", value: p.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "SecureNote": {
      // Secure note body MUST require explicit Reveal!
      return [
        {
          label: "Secure note",
          value: entry.secureNote?.body ?? "",
          sensitive: true,
          multiline: true,
          copyable: true,
        },
      ];
    }
    case "Code": {
      const cd = entry.code;
      if (!cd) return [];
      return [
        { label: "Code", value: cd.code, sensitive: true, copyable: true },
        { label: "Notes", value: cd.notes, sensitive: false, multiline: true, copyable: true },
      ];
    }
    case "Passport": {
      const pp = entry.passport;
      if (!pp) return [];
      return [
        { label: "Passport number", value: pp.number, sensitive: true, copyable: true },
        { label: "Type", value: pp.passportType, sensitive: false, copyable: true },
        { label: "Issuing country", value: pp.issuingCountry, sensitive: false, copyable: true },
        { label: "Issuing authority", value: pp.issuingAuthority, sensitive: false, copyable: true },
        { label: "Authority code", value: pp.issuingAuthorityCode, sensitive: false, copyable: true },
        { label: "Issue date", value: pp.issueDate, sensitive: false, copyable: true },
        { label: "Expiration date", value: pp.expirationDate, sensitive: false, copyable: true },
        { label: "Place of birth", value: pp.placeOfBirth, sensitive: false, copyable: true },
      ];
    }
    case "SimpleNote": {
      // Simple note displays immediately when opened!
      return [
        {
          label: "Note",
          value: entry.simpleNote?.body ?? "",
          sensitive: false,
          multiline: true,
          copyable: true,
        },
      ];
    }
  }
}

export interface DetailViewHandle {
  readonly element: HTMLElement;
  maskAllSecrets(): void;
}

export function renderEntryDetailView(opts: {
  readonly entry: vault_domain_IndexedEntry;
  readonly bankName: string | null;
  readonly bankArchived: boolean;
  readonly safeUrl: string | null;
  readonly hasDraft: boolean;
  readonly readOnly: boolean;
  readonly onEdit: () => void;
  readonly onDelete: () => void;
  readonly onClose: () => void;
  readonly onCopy: (text: string, label: string) => void;
}): DetailViewHandle {
  const wrap = el("section", { className: "card" });
  const header = el("div", { className: "row space-between" });
  const titleBox = el("div");
  titleBox.append(
    el("h2", { text: `${opts.entry.payload.favorite ? "★ " : ""}${opts.entry.payload.title}` }),
    el("p", {
      className: "muted",
      text: `${entryTypeLabel(opts.entry.payload.entryType)} · seq ${opts.entry.changeSeq}`,
    }),
  );

  const actions = el("div", { className: "row" });
  if (opts.safeUrl) {
    const openBtn = el("button", { text: "Open website" });
    openBtn.addEventListener("click", () => {
      window.open(opts.safeUrl!, "_blank", "noopener,noreferrer");
    });
    actions.append(openBtn);
  }
  if (!opts.readOnly) {
    const editBtn = el("button", {
      className: "primary",
      text: opts.hasDraft ? "Resume Draft" : "Edit",
    });
    editBtn.addEventListener("click", opts.onEdit);
    const delBtn = el("button", { className: "danger", text: "Delete" });
    delBtn.addEventListener("click", opts.onDelete);
    actions.append(editBtn, delBtn);
  }
  const closeBtn = el("button", { text: "Close" });
  closeBtn.addEventListener("click", opts.onClose);
  actions.append(closeBtn);
  header.append(titleBox, actions);
  wrap.append(header);

  const maskCallbacks: Array<() => void> = [];
  const fields = extractDetailFields(opts.entry.payload, opts.bankName, opts.bankArchived);
  const grid = el("div", { className: "detail-grid" });

  for (const f of fields) {
    if (!f.value) continue;
    const row = el("div", { className: "detail-row" });
    const labelEl = el("span", { className: "detail-label", text: f.label });
    const valEl = el(f.multiline ? "pre" : "code", {
      className: "detail-val",
      text: f.sensitive ? "••••••••••••" : f.value,
    });
    const btnGroup = el("div", { className: "row" });
    let revealed = false;

    if (f.sensitive) {
      const revealBtn = el("button", { text: "Reveal" });
      const hide = () => {
        revealed = false;
        valEl.textContent = "••••••••••••";
        revealBtn.textContent = "Reveal";
      };
      maskCallbacks.push(hide);
      revealBtn.addEventListener("click", () => {
        if (revealed) {
          hide();
        } else {
          revealed = true;
          valEl.textContent = f.value;
          revealBtn.textContent = "Hide";
        }
      });
      btnGroup.append(revealBtn);
    }

    if (f.copyable) {
      // Copy without revealing!
      const copyBtn = el("button", { text: "Copy" });
      copyBtn.addEventListener("click", () => opts.onCopy(f.value, f.label));
      btnGroup.append(copyBtn);
    }

    row.append(labelEl, valEl, btnGroup);
    grid.append(row);
  }
  wrap.append(grid);

  return {
    element: wrap,
    maskAllSecrets() {
      for (const fn of maskCallbacks) fn();
    },
  };
}

export interface EntryEditorHandle {
  readonly element: HTMLElement;
  maskAllSecrets(): void;
  applyGeneratedPassword(password: string): void;
  showCardOcrSuggestion(suggestion: card_ocr_CardOcrSuggestion | null, note?: string): void;
  getCurrentDraft(): vault_domain_DraftPayload;
}

export function renderEntryEditor(opts: {
  readonly initialDraft: vault_domain_DraftPayload;
  readonly conflict: vault_domain_DraftConflictStatus;
  readonly selectableBanks: readonly vault_domain_BankChoice[];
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
}): EntryEditorHandle {
  let draft: vault_domain_DraftPayload = structuredClone(opts.initialDraft);
  const wrap = el("section", { className: "card" });
  const heading = el("h2", {
    text: `${draft.targetEntryId ? "Edit" : "New"} ${entryTypeLabel(draft.entry.entryType)}`,
  });
  wrap.append(heading);

  // A25 / A26 Conflict banners
  if (opts.conflict.kind === "Outdated") {
    const curVer = opts.conflict.currentServerVersion;
    const banner = el("div", { className: "conflict-banner" });
    banner.append(
      el("p", {
        className: "banner-warn",
        text: "This entry was changed on another device.",
      }),
    );
    const actRow = el("div", { className: "row" });
    const reloadBtn = el("button", { text: "Discard my edits and reload" });
    reloadBtn.addEventListener("click", () => {
      if (draft.targetEntryId) {
        opts.onReloadDiscardOutdated(draft.draftId, draft.targetEntryId);
      }
    });
    const forceBtn = el("button", { className: "primary", text: "Save anyway" });
    forceBtn.addEventListener("click", () => opts.onSaveAnywayOutdated(draft, curVer));
    actRow.append(reloadBtn, forceBtn);
    banner.append(actRow);
    wrap.append(banner);
  } else if (opts.conflict.kind === "Deleted") {
    const banner = el("div", { className: "conflict-banner" });
    banner.append(
      el("p", {
        className: "banner-warn",
        text: "This entry was deleted on another device.",
      }),
    );
    const actRow = el("div", { className: "row" });
    const saveNewBtn = el("button", { className: "primary", text: "Save as new" });
    saveNewBtn.addEventListener("click", () => opts.onSaveAsNewDeleted(draft));
    const discardBtn = el("button", { className: "danger", text: "Discard" });
    discardBtn.addEventListener("click", () => opts.onDiscardCancel(draft.draftId));
    actRow.append(saveNewBtn, discardBtn);
    banner.append(actRow);
    wrap.append(banner);
  }

  const form = el("div", { className: "form-grid" });
  const secretInputs: HTMLInputElement[] = [];
  let activePasswordInput: HTMLInputElement | null = null;
  let cardBankSelect: HTMLSelectElement | null = null;
  let cardHolderInput: HTMLInputElement | null = null;
  let cardNumberInput: HTMLInputElement | null = null;
  let cardExpirationInput: HTMLInputElement | null = null;
  let ocrBannerEl: HTMLElement | null = null;
  let latestOcrSuggestion: card_ocr_CardOcrSuggestion | null = null;

  const emitChange = () => {
    draft = { ...draft, updatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, "Z") };
    opts.onDraftChanged(draft);
  };

  // Common fields: Title & Favorite
  const titleInput = el("input", { placeholder: "Title *", value: draft.entry.title });
  titleInput.addEventListener("input", () => {
    draft = { ...draft, entry: { ...draft.entry, title: titleInput.value } };
    emitChange();
  });

  const favLabel = el("label", { className: "checkbox-row" });
  const favCheck = el("input", { type: "checkbox" });
  favCheck.checked = draft.entry.favorite;
  favCheck.addEventListener("change", () => {
    draft = { ...draft, entry: { ...draft.entry, favorite: favCheck.checked } };
    emitChange();
  });
  favLabel.append(favCheck, el("span", { text: "Favorite" }));
  form.append(el("label", { text: "Title" }), titleInput, favLabel);

  const addTextField = (
    labelText: string,
    value: string,
    onChange: (v: string) => void,
    fieldOpts?: { sensitive?: boolean; multiline?: boolean; withGenerator?: boolean },
  ) => {
    form.append(el("label", { text: labelText }));
    if (fieldOpts?.multiline) {
      const ta = document.createElement("textarea");
      ta.rows = 4;
      ta.value = value;
      ta.addEventListener("input", () => {
        onChange(ta.value);
        emitChange();
      });
      form.append(ta);
      return;
    }
    const row = el("div", { className: "row" });
    const inp = el("input", {
      type: fieldOpts?.sensitive ? "password" : "text",
      value,
    });
    inp.addEventListener("input", () => {
      onChange(inp.value);
      emitChange();
    });
    row.append(inp);
    if (fieldOpts?.sensitive) {
      secretInputs.push(inp);
      const toggleBtn = el("button", { text: "Reveal" });
      toggleBtn.type = "button";
      toggleBtn.addEventListener("click", () => {
        const showing = inp.type === "text";
        inp.type = showing ? "password" : "text";
        toggleBtn.textContent = showing ? "Reveal" : "Hide";
      });
      row.append(toggleBtn);
    }
    if (fieldOpts?.withGenerator) {
      activePasswordInput = inp;
      const genBtn = el("button", { text: "Generate" });
      genBtn.type = "button";
      genBtn.addEventListener("click", opts.onOpenPasswordGenerator);
      row.append(genBtn);
    }
    form.append(row);
  };

  switch (draft.entry.entryType) {
    case "WebsiteLogin": {
      const w = draft.entry.website ?? { url: "", username: "", email: "", password: "", notes: "" };
      const update = (patch: Partial<typeof w>) => {
        draft = {
          ...draft,
          entry: { ...draft.entry, website: { ...(draft.entry.website ?? w), ...patch } },
        };
      };
      addTextField("URL", w.url, (url) => update({ url }));
      addTextField("Username", w.username, (username) => update({ username }));
      addTextField("Email", w.email, (email) => update({ email }));
      addTextField("Password", w.password, (password) => update({ password }), {
        sensitive: true,
        withGenerator: true,
      });
      addTextField("Notes", w.notes, (notes) => update({ notes }), { multiline: true });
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
        draft = {
          ...draft,
          entry: { ...draft.entry, card: { ...(draft.entry.card ?? c), ...patch } },
        };
      };

      // Gate 2 Offline Bilingual Card OCR box (front/back photo or camera; CVV/PIN strictly manual!)
      if (opts.onScanCardPhoto || opts.onScanCardCamera) {
        const ocrBox = el("div", { className: "subcard" });
        ocrBox.append(
          el("strong", { text: "Offline card scan (Latin / Cyrillic)" }),
          el("p", {
            className: "muted",
            text: "CVV and PIN are never scanned and must be entered manually. Images are discarded immediately.",
          }),
        );
        const ocrRow = el("div", { className: "row" });
        const sideSelect = document.createElement("select");
        sideSelect.ariaLabel = "Card side";
        for (const [val, label] of [
          ["front", "Front side"],
          ["back", "Back side"],
        ] as const) {
          const opt = document.createElement("option");
          opt.value = val;
          opt.textContent = label;
          sideSelect.append(opt);
        }
        ocrRow.append(sideSelect);

        if (opts.onScanCardPhoto) {
          const photoInput = document.createElement("input");
          photoInput.type = "file";
          photoInput.accept = "image/*";
          photoInput.className = "card-ocr-file-input";
          photoInput.addEventListener("change", () => {
            const file = photoInput.files?.[0];
            photoInput.value = "";
            if (file) {
              opts.onScanCardPhoto!(file, sideSelect.value as "front" | "back");
            }
          });
          ocrRow.append(photoInput);
        }
        if (opts.onScanCardCamera) {
          const camBtn = el("button", { text: "Scan with camera" });
          camBtn.type = "button";
          camBtn.addEventListener("click", () =>
            opts.onScanCardCamera!(sideSelect.value as "front" | "back"),
          );
          ocrRow.append(camBtn);
        }
        ocrBox.append(ocrRow);

        ocrBannerEl = el("div", { className: "ocr-suggestion-banner" });
        ocrBannerEl.hidden = true;
        ocrBox.append(ocrBannerEl);
        form.append(ocrBox);
      }

      form.append(el("label", { text: "Bank (A16)" }));
      const sel = document.createElement("select");
      cardBankSelect = sel;
      const noneOpt = document.createElement("option");
      noneOpt.value = "";
      noneOpt.textContent = "— No bank —";
      sel.append(noneOpt);
      for (const b of opts.selectableBanks) {
        const optEl = document.createElement("option");
        optEl.value = b.bankId;
        optEl.textContent = b.archived ? `${b.name} (Archived)` : b.name;
        sel.append(optEl);
      }
      sel.value = c.bankId ?? "";
      sel.addEventListener("change", () => {
        update({ bankId: sel.value || null });
        emitChange();
      });
      form.append(sel);
      addTextField("Cardholder", c.cardholder, (cardholder) => update({ cardholder }));
      cardHolderInput = form.querySelectorAll<HTMLInputElement>("input")[form.querySelectorAll("input").length - 1] ?? null;
      addTextField("Card number", c.cardNumber, (cardNumber) => update({ cardNumber }), {
        sensitive: true,
      });
      cardNumberInput = secretInputs[secretInputs.length - 1] ?? null;
      addTextField("Expiration (MM/YY)", c.expiration, (expiration) => update({ expiration }));
      cardExpirationInput = form.querySelectorAll<HTMLInputElement>("input")[form.querySelectorAll("input").length - 1] ?? null;
      addTextField("CVV (manual)", c.cvv, (cvv) => update({ cvv }), { sensitive: true });
      addTextField("PIN (manual)", c.pin, (pin) => update({ pin }), { sensitive: true });
      addTextField("Notes", c.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "Password": {
      const p = draft.entry.password ?? { username: "", password: "", notes: "" };
      const update = (patch: Partial<typeof p>) => {
        draft = {
          ...draft,
          entry: { ...draft.entry, password: { ...(draft.entry.password ?? p), ...patch } },
        };
      };
      addTextField("Username (optional)", p.username, (username) => update({ username }));
      addTextField("Password", p.password, (password) => update({ password }), {
        sensitive: true,
        withGenerator: true,
      });
      addTextField("Notes", p.notes, (notes) => update({ notes }), { multiline: true });
      break;
    }
    case "SecureNote": {
      const sn = draft.entry.secureNote ?? { body: "" };
      addTextField(
        "Secure note body",
        sn.body,
        (body) => {
          draft = { ...draft, entry: { ...draft.entry, secureNote: { body } } };
        },
        { multiline: true },
      );
      break;
    }
    case "Code": {
      const cd = draft.entry.code ?? { code: "", notes: "" };
      const update = (patch: Partial<typeof cd>) => {
        draft = {
          ...draft,
          entry: { ...draft.entry, code: { ...(draft.entry.code ?? cd), ...patch } },
        };
      };
      addTextField("Code", cd.code, (code) => update({ code }), { sensitive: true });
      addTextField("Notes", cd.notes, (notes) => update({ notes }), { multiline: true });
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
        draft = {
          ...draft,
          entry: { ...draft.entry, passport: { ...(draft.entry.passport ?? pp), ...patch } },
        };
      };
      addTextField("Passport number", pp.number, (number) => update({ number }), { sensitive: true });
      addTextField("Type", pp.passportType, (passportType) => update({ passportType }));
      addTextField("Issuing country", pp.issuingCountry, (issuingCountry) => update({ issuingCountry }));
      addTextField("Issuing authority", pp.issuingAuthority, (issuingAuthority) =>
        update({ issuingAuthority }),
      );
      addTextField("Issuing authority code", pp.issuingAuthorityCode, (issuingAuthorityCode) =>
        update({ issuingAuthorityCode }),
      );
      addTextField("Issue date", pp.issueDate, (issueDate) => update({ issueDate }));
      addTextField("Expiration date", pp.expirationDate, (expirationDate) =>
        update({ expirationDate }),
      );
      addTextField("Place of birth", pp.placeOfBirth, (placeOfBirth) => update({ placeOfBirth }));
      break;
    }
    case "SimpleNote": {
      const n = draft.entry.simpleNote ?? { body: "" };
      addTextField(
        "Note text",
        n.body,
        (body) => {
          draft = { ...draft, entry: { ...draft.entry, simpleNote: { body } } };
        },
        { multiline: true },
      );
      break;
    }
  }

  wrap.append(form);

  const footer = el("div", { className: "row" });
  // A26: NEVER offer normal overwrite Save when original entry was deleted!
  if (opts.conflict.kind !== "Deleted") {
    const saveBtn = el("button", { className: "primary", text: "Save" });
    saveBtn.addEventListener("click", () => {
      if (opts.conflict.kind === "Outdated") {
        opts.onSaveAnywayOutdated(draft, opts.conflict.currentServerVersion);
      } else {
        opts.onSaveNormal(draft);
      }
    });
    footer.append(saveBtn);
  }
  const cancelBtn = el("button", { text: "Cancel (discard draft)" });
  cancelBtn.addEventListener("click", () => opts.onDiscardCancel(draft.draftId));
  footer.append(cancelBtn);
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
    if (suggestion.bankNameHint) parts.push(`Bank: ${suggestion.bankNameHint}`);
    if (suggestion.cardholder) parts.push(`Cardholder: ${suggestion.cardholder}`);
    if (suggestion.cardNumber) parts.push(`Card: •••• ${suggestion.cardNumber.slice(-4)}`);
    if (suggestion.expiration) parts.push(`Exp: ${suggestion.expiration}`);

    ocrBannerEl.append(
      el("p", {
        className: "muted",
        text:
          parts.length > 0
            ? `Unconfirmed OCR suggestions: ${parts.join(" · ")}${note ? ` (${note})` : ""}`
            : "No high-confidence card fields recognized. Uncertain fields were left blank.",
      }),
    );

    const actRow = el("div", { className: "row" });
    if (parts.length > 0) {
      const applyBtn = el("button", { className: "primary", text: "Apply suggestions" });
      applyBtn.type = "button";
      applyBtn.addEventListener("click", () => {
        const s = latestOcrSuggestion;
        if (!s) return;
        // Apply ONLY recognized non-empty suggestions into editable fields WITHOUT saving!
        // Never touches CVV or PIN.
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
    const discardBtn = el("button", { text: "Discard suggestions" });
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
    maskAllSecrets() {
      for (const inp of secretInputs) {
        inp.type = "password";
      }
      renderOcrSuggestionBanner(null);
    },
    applyGeneratedPassword(password: string) {
      // Use fills editable password field WITHOUT saving the entry!
      if (activePasswordInput) {
        activePasswordInput.value = password;
        activePasswordInput.dispatchEvent(new Event("input"));
      }
    },
    showCardOcrSuggestion(suggestion, note) {
      renderOcrSuggestionBanner(suggestion, note);
    },
    getCurrentDraft() {
      return draft;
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
  readonly onGenerate: (options: crypto_format_PasswordGenOptions) => void;
  readonly onUse: (password: string) => void;
  readonly onClearPreview: () => void;
}): PasswordGeneratorDialogHandle {
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog";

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

  const triggerGen = () => opts.onGenerate(currentOptions());

  lenRange.addEventListener("input", () => {
    lenNum.value = lenRange.value;
    lenLabel.textContent = `Length: ${lenNum.value}`;
    triggerGen();
  });
  lenNum.addEventListener("input", () => {
    lenRange.value = String(Math.min(64, Math.max(4, Number(lenNum.value) || 15)));
    lenLabel.textContent = `Length: ${lenNum.value}`;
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
  btnRow.append(genBtn, useBtn, cancelBtn);

  dialog.append(
    title,
    candidateEl,
    meterWrap,
    ratingEl,
    errEl,
    lenRow,
    lowerT.lbl,
    upperT.lbl,
    digitT.lbl,
    symT.lbl,
    lookT.lbl,
    btnRow,
  );

  const handle: PasswordGeneratorDialogHandle = {
    dialog,
    open() {
      currentCandidate = "";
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
        errEl.textContent = `Invalid generator settings: ${res.code ?? "error"}`;
        ratingEl.textContent = "";
        for (const s of segments) s.dataset.active = "false";
        useBtn.hidden = true;
        return;
      }
      errEl.textContent = "";
      useBtn.hidden = false;
      currentCandidate = res.generated.password;
      candidateEl.textContent = res.generated.password;
      ratingEl.textContent = `${res.generated.strengthRating.replace("_", " ")} (${res.generated.entropyBits} bits)`;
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
  readonly onClose: () => void;
}): HTMLElement {
  const wrap = el("section", { className: "card" });
  const top = el("div", { className: "row space-between" });
  top.append(el("h2", { text: "Personal Banks (A16 — Archive / Restore)" }));
  const closeBtn = el("button", { text: "Close" });
  closeBtn.addEventListener("click", opts.onClose);
  top.append(closeBtn);
  wrap.append(top);

  if (!opts.readOnly) {
    const addRow = el("div", { className: "row" });
    const nameInput = el("input", { placeholder: "New bank name (EN/RU)" });
    const addBtn = el("button", { className: "primary", text: "Add bank" });
    addBtn.addEventListener("click", () => {
      if (!nameInput.value.trim()) return;
      opts.onSaveBank(null, nameInput.value.trim(), false);
      nameInput.value = "";
    });
    addRow.append(nameInput, addBtn);
    wrap.append(addRow);
  }

  const list = el("ul", { className: "list" });
  for (const b of opts.banks) {
    const li = el("li", { className: "row space-between" });
    const nameInput = el("input", { value: b.payload.name });
    nameInput.disabled = opts.readOnly;
    const controls = el("div", { className: "row" });
    if (!opts.readOnly) {
      const renameBtn = el("button", { text: "Rename" });
      renameBtn.addEventListener("click", () => {
        if (!nameInput.value.trim()) return;
        opts.onSaveBank(b.bankId, nameInput.value.trim(), b.payload.archived);
      });
      const toggleBtn = el("button", {
        text: b.payload.archived ? "Restore" : "Archive",
      });
      toggleBtn.addEventListener("click", () => {
        opts.onSaveBank(b.bankId, b.payload.name, !b.payload.archived);
      });
      controls.append(renameBtn, toggleBtn);
    }
    const badge = el("span", {
      className: "muted",
      text: b.payload.archived ? "Archived" : "Active",
    });
    li.append(nameInput, badge, controls);
    list.append(li);
  }
  wrap.append(list);
  return wrap;
}
