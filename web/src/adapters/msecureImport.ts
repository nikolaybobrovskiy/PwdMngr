import type {
  vault_domain_EntryType,
  vault_domain_VaultEntryPayload,
} from "../../../generated/ak0/ClientCore/ClientCore.ts";
import { normalizeTagName, TAG_NAME_MAX } from "../tagName.ts";

/**
 * Pure, zero-dependency mSecure 5/6 CSV parser and classifier.
 * Designed to run inside the vault Web Worker so raw CSV text and plaintext
 * secrets never persist to storage or leak into UI preview/diagnostics.
 */

export const MSECURE_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MSECURE_MAX_RECORDS = 5_000;

export type MsecureParseErrorCode =
  | "empty_file"
  | "file_too_large"
  | "unsupported_binary"
  | "too_many_records"
  | "invalid_csv"
  | "no_records";

export type MsecureCandidateStatus = "new" | "duplicate" | "conflict";

export interface MsecureParsedField {
  readonly label: string;
  readonly typeCode: number | null;
  readonly value: string;
}

export interface MsecureParsedCandidate {
  readonly id: string;
  readonly rowNumber: number;
  readonly originalTemplate: string;
  readonly payload: vault_domain_VaultEntryPayload;
  readonly bankName?: string;
  readonly tagNames?: readonly string[];
  /** How earlier versions saved this row, when that differs. Used only to recognize it as already imported. */
  readonly earlierPayload?: vault_domain_VaultEntryPayload;
  readonly warnings: readonly string[];
}

export interface MsecurePreviewCandidate {
  readonly id: string;
  readonly title: string;
  readonly entryType: vault_domain_EntryType;
  readonly originalTemplate: string;
  readonly status: MsecureCandidateStatus;
  readonly bankName?: string;
  readonly warnings: readonly string[];
}

export interface MsecurePreviewSummary {
  readonly totalParsed: number;
  readonly newCount: number;
  readonly duplicateCount: number;
  readonly conflictCount: number;
  readonly newBankCount: number;
  readonly countsByType: Readonly<Partial<Record<vault_domain_EntryType, number>>>;
  readonly warnings: readonly string[];
  readonly rowErrors: readonly string[];
  readonly formatDetected: "msecure6_header" | "msecure_csv_no_header" | "msecure_legacy_semicolon";
  readonly candidates: readonly MsecurePreviewCandidate[];
}

export interface MsecureExistingBank {
  readonly bankId: string;
  readonly name: string;
  readonly archived: boolean;
}

export function normalizeBankName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface MsecureParseResult {
  readonly ok: true;
  readonly formatDetected: "msecure6_header" | "msecure_csv_no_header" | "msecure_legacy_semicolon";
  readonly candidates: readonly MsecureParsedCandidate[];
  readonly warnings: readonly string[];
  readonly rowErrors: readonly string[];
}

export interface MsecureParseFailure {
  readonly ok: false;
  readonly code: MsecureParseErrorCode;
}

const KNOWN_BINARY_EXT = /\.(msim|msb|msix|zip|7z|rar|pdf|png|jpe?g)$/i;

/** RFC-4180 CSV parser preserving multiline quoted fields, escaped quotes, and exact whitespace. */
export function parseCsvRows(input: string, delimiter = ","): string[][] {
  let text = input;
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"") {
      if (field.length === 0) {
        inQuotes = true;
      } else {
        field += ch;
      }
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error("unterminated_quote");
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== "") rows.push(row);
  }
  return rows;
}

/**
 * Splits `Label|type|data` on the first two raw `|` separators (never swallowing a leading `|`
 * in the value of `Password|8||abc` as an escaped `||`). Inside `data`, `||` is unescaped to `|`.
 */
export function parseMsecureFieldCell(cell: string): MsecureParsedField | null {
  if (!cell) return null;
  const firstPipe = cell.indexOf("|");
  if (firstPipe < 0) return null;
  const secondPipe = cell.indexOf("|", firstPipe + 1);
  if (secondPipe < 0) return null;

  const label = cell.slice(0, firstPipe).replace(/\|\|/g, "|").trim();
  const typeText = cell.slice(firstPipe + 1, secondPipe).trim();
  const typeCode = /^\d+$/.test(typeText) ? Number.parseInt(typeText, 10) : null;
  // Never trim value: passwords/PINs/codes may have meaningful leading/trailing spaces.
  const value = cell.slice(secondPipe + 1).replace(/\|\|/g, "|");
  return { label, typeCode, value };
}

function normalizeText(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}

function stripMsecureTitleId(rawTitle: string): string {
  // Some mSecure exports encode title as "Gmail|410001".
  const idx = rawTitle.lastIndexOf("|");
  if (idx > 0 && /^\d+$/.test(rawTitle.slice(idx + 1).trim()) && rawTitle[idx - 1] !== "|") {
    return rawTitle.slice(0, idx).replace(/\|\|/g, "|").trim();
  }
  return rawTitle.replace(/\|\|/g, "|").trim();
}

function unescapeInlineNewlines(value: string): string {
  // mSecure sometimes exports literal \n inside single-line notes; keep passwords untouched.
  return value.replace(/\\r\\n|\\n/g, "\n");
}

function classifyTemplate(template: string): vault_domain_EntryType {
  const t = normalizeText(template);
  if (
    t === "login" ||
    t === "web logins" ||
    t === "web login" ||
    t === "logins" ||
    t === "email account" ||
    t === "email" ||
    t === "вход" ||
    t === "вход на сайт" ||
    t === "логин" ||
    t === "электронная почта" ||
    t === "почта"
  ) {
    return "WebsiteLogin";
  }
  if (
    t === "credit card" ||
    t === "debit card" ||
    t === "payment card" ||
    t === "credit cards" ||
    t === "кредитная карта" ||
    t === "дебетовая карта" ||
    t === "банковская карта"
  ) {
    return "PaymentCard";
  }
  if (t === "password" || t === "пароль") {
    return "Password";
  }
  if (
    t === "pin" ||
    t === "pin code" ||
    t === "combination" ||
    t === "code" ||
    t === "код" ||
    t === "пин" ||
    t === "пин-код"
  ) {
    return "Code";
  }
  if (t === "passport" || t === "паспорт") {
    return "Passport";
  }
  // Never map unknown templates to SimpleNote — default to SecureNote.
  return "SecureNote";
}

function matchLabel(label: string, patterns: readonly RegExp[]): boolean {
  const norm = normalizeText(label);
  return patterns.some((re) => re.test(norm));
}

const RE_URL = /^(website|web\s*site|url|site|address|login\s*url|сайт|адрес|веб-?сайт|ссылка)$/;
const RE_USER = /^(username|user\s*name|user|login|account|логин|имя\s*пользователя|пользователь)$/;
const RE_EMAIL = /^(email|e-?mail|mail|почта|э-?почта|эл\.?\s*почта)$/;
const RE_PASS = /^(password|pass|pwd|пароль)$/;
const RE_CARD_NUM = /^(card\s*number|number|card\s*no\.?|номер\s*карты|номер)$/;
const RE_CARD_HOLDER = /^(cardholder|card\s*holder|name\s*on\s*card|name|owner|держатель|владелец|имя\s*держателя)$/;
const RE_CARD_EXP = /^(exp|exp\.?\s*date|expiry|expiration|expiration\s*date|valid\s*thru|срок|срок\s*действия|действительна?\s*до)$/;
const RE_CARD_CVV = /^(cvv|cvc|cvv2|cvc2|security\s*code|csc|cid|код\s*безопасности|защитный\s*код)$/;
const RE_CARD_PIN = /^(pin|pin\s*code|пин|пин-?код)$/;
const RE_CARD_BANK = /^(bank|bank\s*name|issuer|issuing\s*bank|банк|название\s*банка|эмитент)$/;
const RE_CODE = /^(code|pin|pin\s*code|combination|passcode|код|пин|комбинация)$/;
const RE_PASSPORT_NUM = /^(number|passport\s*number|series|номер|серия\s*и\s*номер|номер\s*паспорта)$/;
const RE_PASSPORT_TYPE = /^(type|passport\s*type|тип)$/;
const RE_PASSPORT_COUNTRY = /^(country|issuing\s*country|страна|страна\s*выдачи)$/;
const RE_PASSPORT_AUTH = /^(authority|issuing\s*authority|issued\s*by|кем\s*выдан|орган\s*выдачи)$/;
const RE_PASSPORT_AUTH_CODE = /^(authority\s*code|division\s*code|department\s*code|код\s*подразделения)$/;
const RE_PASSPORT_ISSUE = /^(issue\s*date|date\s*of\s*issue|issued|дата\s*выдачи)$/;
const RE_PASSPORT_EXP = /^(expiration|expiration\s*date|expiry|valid\s*until|действителен\s*до|срок\s*действия)$/;
const RE_PASSPORT_POB = /^(place\s*of\s*birth|birth\s*place|birthplace|место\s*рождения)$/;

function appendExtra(notesParts: string[], label: string, value: string): void {
  if (!value) return;
  notesParts.push(label ? `${label}: ${value}` : value);
}

function normalizeUrlIfBare(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  if (/^[^\s]+\.[^\s]+/.test(s) && !s.includes("@")) return `https://${s}`;
  return s;
}

/** mSecure tags become real tags. Names over the 64-character limit stay in the notes. */
function splitTags(cell: string, separator?: string): { readonly names: readonly string[]; readonly rest: string } {
  const byNorm = new Map<string, string>();
  const rest: string[] = [];
  for (const part of separator ? cell.split(separator) : [cell]) {
    const name = part.trim().replace(/\s+/g, " ");
    if (!name || normalizeText(name) === "unassigned") continue;
    if ([...name].length > TAG_NAME_MAX) rest.push(name);
    else if (!byNorm.has(normalizeTagName(name))) byNorm.set(normalizeTagName(name), name);
  }
  return { names: [...byNorm.values()], rest: rest.join(",") };
}

function withTags(candidate: MsecureParsedCandidate, tags: ReturnType<typeof splitTags>): MsecureParsedCandidate {
  return tags.names.length ? { ...candidate, tagNames: tags.names } : candidate;
}

// Earlier versions wrote tags into the notes. Ignore that line so importing the same file again finds those entries.
function withoutTagLine(notes: string | undefined): string {
  return (notes ?? "").replace(/^Tags: .*(?:\n|$)/m, "").replace(/^\n+|\n+$/g, "");
}

function buildSecureNoteBody(
  template: string,
  tags: string,
  note: string,
  fields: readonly MsecureParsedField[],
): string {
  const lines: string[] = [];
  if (template && normalizeText(template) !== "secure note" && normalizeText(template) !== "note" && normalizeText(template) !== "заметка") {
    lines.push(`Type: ${template}`);
  }
  if (tags && normalizeText(tags) !== "unassigned") {
    lines.push(`Tags: ${tags}`);
  }
  for (const f of fields) {
    if (!f.value) continue;
    lines.push(f.label ? `${f.label}: ${f.value}` : f.value);
  }
  if (note) {
    if (lines.length > 0) lines.push("");
    lines.push(note);
  }
  return lines.join("\n");
}

function mapRowToCandidate(
  row: readonly string[],
  rowIndex: number,
): { candidate?: MsecureParsedCandidate; error?: string } {
  if (row.length < 2) {
    return { error: `Row ${rowIndex}: fewer than 2 columns` };
  }
  const rawTitle = row[0] ?? "";
  const template = (row[1] ?? "").trim();
  const tags = splitTags(row[2] ?? "", ",").rest;
  const rawNote = unescapeInlineNewlines(row[3] ?? "");
  const title = stripMsecureTitleId(rawTitle) || template || `Entry ${rowIndex}`;
  const warnings: string[] = [];

  if (!stripMsecureTitleId(rawTitle)) {
    warnings.push("missing_title_fallback");
  }

  const parsedFields: MsecureParsedField[] = [];
  for (let i = 4; i < row.length; i++) {
    const cell = row[i] ?? "";
    if (!cell) continue;
    const f = parseMsecureFieldCell(cell);
    if (f) {
      parsedFields.push(f);
    } else {
      // Preserve unrecognized raw cell verbatim instead of dropping it.
      parsedFields.push({ label: `Field ${i - 3}`, typeCode: null, value: cell.replace(/\|\|/g, "|") });
      warnings.push("unstructured_field_preserved");
    }
  }

  const entryType = classifyTemplate(template);
  const tagNote = tags && normalizeText(tags) !== "unassigned" ? `Tags: ${tags}` : "";

  if (entryType === "WebsiteLogin") {
    let url = "";
    let username = "";
    let email = "";
    let password = "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);

    for (const f of parsedFields) {
      if (!url && (f.typeCode === 2 || matchLabel(f.label, [RE_URL]))) {
        url = normalizeUrlIfBare(f.value);
      } else if (!email && matchLabel(f.label, [RE_EMAIL])) {
        email = f.value;
      } else if (!username && (f.typeCode === 7 || matchLabel(f.label, [RE_USER]))) {
        username = f.value;
      } else if (!password && (f.typeCode === 8 || matchLabel(f.label, [RE_PASS]))) {
        password = f.value;
      } else {
        appendExtra(extras, f.label, f.value);
      }
    }
    if (rawNote) extras.push(rawNote);
    if (extras.length > (tagNote ? 1 : 0) + (rawNote ? 1 : 0)) {
      warnings.push("extra_fields_in_notes");
    }

    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Login",
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "WebsiteLogin",
          title,
          favorite: false,
          website: { url, username, email, password, notes: extras.join("\n") },
        },
      },
    };
  }

  if (entryType === "PaymentCard") {
    let cardNumber = "";
    let cardholder = "";
    let expiration = "";
    let cvv = "";
    let pin = "";
    let bankName = "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);

    for (const f of parsedFields) {
      if (!cardNumber && (f.typeCode === 12 || matchLabel(f.label, [RE_CARD_NUM]))) {
        cardNumber = f.value.trim();
      } else if (!bankName && matchLabel(f.label, [RE_CARD_BANK])) {
        bankName = f.value.trim();
      } else if (!cvv && matchLabel(f.label, [RE_CARD_CVV])) {
        cvv = f.value;
      } else if (!pin && matchLabel(f.label, [RE_CARD_PIN])) {
        pin = f.value;
      } else if (!expiration && (f.typeCode === 11 || matchLabel(f.label, [RE_CARD_EXP]))) {
        expiration = f.value.trim();
      } else if (!cardholder && matchLabel(f.label, [RE_CARD_HOLDER])) {
        cardholder = f.value.trim();
      } else {
        appendExtra(extras, f.label, f.value);
      }
    }
    if (rawNote) extras.push(rawNote);
    if (extras.length > (tagNote ? 1 : 0) + (rawNote ? 1 : 0)) {
      warnings.push("extra_fields_in_notes");
    }

    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Credit Card",
        ...(bankName ? { bankName } : {}),
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "PaymentCard",
          title,
          favorite: false,
          card: {
            bankId: null,
            cardholder,
            cardNumber,
            expiration,
            cvv,
            pin,
            notes: extras.join("\n"),
          },
        },
      },
    };
  }

  if (entryType === "Password") {
    let username = "";
    let password = "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);

    for (const f of parsedFields) {
      if (!password && (f.typeCode === 8 || matchLabel(f.label, [RE_PASS]))) {
        password = f.value;
      } else if (!username && (f.typeCode === 7 || matchLabel(f.label, [RE_USER, RE_EMAIL]))) {
        username = f.value;
      } else {
        appendExtra(extras, f.label, f.value);
      }
    }
    if (rawNote) extras.push(rawNote);
    if (!password) {
      // PwdMngr Password requires a non-empty password; preserve lossless as SecureNote.
      warnings.push("mapped_to_secure_note");
      return {
        candidate: {
          id: `ms_${rowIndex}`,
          rowNumber: rowIndex,
          originalTemplate: template || "Password",
          warnings,
          payload: {
            schemaVersion: 1,
            entryType: "SecureNote",
            title,
            favorite: false,
            secureNote: { body: buildSecureNoteBody(template, tags, rawNote, parsedFields) },
          },
        },
      };
    }

    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Password",
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "Password",
          title,
          favorite: false,
          password: { username, password, notes: extras.join("\n") },
        },
      },
    };
  }

  if (entryType === "Code") {
    let code = "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);

    for (const f of parsedFields) {
      if (!code && (f.typeCode === 9 || f.typeCode === 8 || matchLabel(f.label, [RE_CODE]))) {
        code = f.value;
      } else {
        appendExtra(extras, f.label, f.value);
      }
    }
    if (rawNote) extras.push(rawNote);
    if (!code) {
      warnings.push("mapped_to_secure_note");
      return {
        candidate: {
          id: `ms_${rowIndex}`,
          rowNumber: rowIndex,
          originalTemplate: template || "Code",
          warnings,
          payload: {
            schemaVersion: 1,
            entryType: "SecureNote",
            title,
            favorite: false,
            secureNote: { body: buildSecureNoteBody(template, tags, rawNote, parsedFields) },
          },
        },
      };
    }

    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Code",
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "Code",
          title,
          favorite: false,
          code: { code, notes: extras.join("\n") },
        },
      },
    };
  }

  if (entryType === "Passport") {
    let number = "";
    let passportType = "";
    let issuingCountry = "";
    let issuingAuthority = "";
    let issuingAuthorityCode = "";
    let issueDate = "";
    let expirationDate = "";
    let placeOfBirth = "";
    let hasExtras = Boolean(rawNote || tagNote);

    for (const f of parsedFields) {
      if (!number && matchLabel(f.label, [RE_PASSPORT_NUM])) number = f.value.trim();
      else if (!passportType && matchLabel(f.label, [RE_PASSPORT_TYPE])) passportType = f.value.trim();
      else if (!issuingCountry && matchLabel(f.label, [RE_PASSPORT_COUNTRY])) issuingCountry = f.value.trim();
      else if (!issuingAuthority && matchLabel(f.label, [RE_PASSPORT_AUTH])) issuingAuthority = f.value.trim();
      else if (!issuingAuthorityCode && matchLabel(f.label, [RE_PASSPORT_AUTH_CODE])) issuingAuthorityCode = f.value.trim();
      else if (!issueDate && matchLabel(f.label, [RE_PASSPORT_ISSUE])) issueDate = f.value.trim();
      else if (!expirationDate && (f.typeCode === 11 || matchLabel(f.label, [RE_PASSPORT_EXP]))) expirationDate = f.value.trim();
      else if (!placeOfBirth && matchLabel(f.label, [RE_PASSPORT_POB])) placeOfBirth = f.value.trim();
      else if (f.value) hasExtras = true;
    }

    // Passport has no notes field: promote to SecureNote if any extra field/note/tag would be lost.
    if (hasExtras) {
      warnings.push("passport_extras_to_secure_note");
      return {
        candidate: {
          id: `ms_${rowIndex}`,
          rowNumber: rowIndex,
          originalTemplate: template || "Passport",
          warnings,
          payload: {
            schemaVersion: 1,
            entryType: "SecureNote",
            title,
            favorite: false,
            secureNote: { body: buildSecureNoteBody(template, tags, rawNote, parsedFields) },
          },
        },
      };
    }

    // Before tags existed, a tag alone turned a passport into a SecureNote.
    const hadTags = splitTags(row[2] ?? "", ",").names.length > 0;
    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Passport",
        warnings,
        ...(hadTags ? { earlierPayload: {
          schemaVersion: 1, entryType: "SecureNote", title, favorite: false,
          secureNote: { body: buildSecureNoteBody(template, "", "", parsedFields) },
        } } : {}),
        payload: {
          schemaVersion: 1,
          entryType: "Passport",
          title,
          favorite: false,
          passport: {
            number,
            passportType,
            issuingCountry,
            issuingAuthority,
            issuingAuthorityCode,
            issueDate,
            expirationDate,
            placeOfBirth,
          },
        },
      },
    };
  }

  // SecureNote fallback — preserves template, tags, every labeled field, and note verbatim.
  if (template && normalizeText(template) !== "secure note" && normalizeText(template) !== "заметка") {
    warnings.push("mapped_to_secure_note");
  }
  return {
    candidate: {
      id: `ms_${rowIndex}`,
      rowNumber: rowIndex,
      originalTemplate: template || "Secure Note",
      warnings,
      payload: {
        schemaVersion: 1,
        entryType: "SecureNote",
        title,
        favorite: false,
        secureNote: { body: buildSecureNoteBody(template, tags, rawNote, parsedFields) },
      },
    },
  };
}

const KNOWN_LEGACY_TEMPLATES = new Set([
  "login", "logins", "web login", "web logins", "вход", "вход на сайт", "логин",
  "email account", "email accounts", "email", "электронная почта", "почта",
  "credit card", "credit cards", "debit card", "payment card",
  "кредитная карта", "дебетовая карта", "банковская карта",
  "password", "пароль",
  "pin", "pin code", "combination", "code", "код", "пин", "пин-код",
  "passport", "паспорт",
  "note", "notes", "secure note", "secure notes", "заметка", "заметки", "защищённая заметка",
  "id document", "id documents", "identity", "bank account", "bank accounts",
  "software license", "membership", "frequent flyer", "calling card",
  "social security", "insurance", "vehicle info", "voice mail", "wireless router",
]);

function isKnownMsecureTemplate(template: string): boolean {
  return KNOWN_LEGACY_TEMPLATES.has(normalizeText(template));
}

function mapLegacySemicolonRow(
  row: readonly string[],
  rowIndex: number,
): { candidate?: MsecureParsedCandidate; error?: string } {
  if (row.length < 4) {
    return { error: `Row ${rowIndex}: fewer than 4 columns` };
  }
  const group = splitTags(row[0] ?? "").rest;
  const template = (row[1] ?? "").trim();
  const rawTitle = (row[2] ?? "").trim();
  const rawNote = unescapeInlineNewlines(row[3] ?? "");
  const title = rawTitle || template || `Entry ${rowIndex}`;
  const warnings: string[] = [];
  if (!rawTitle) warnings.push("missing_title_fallback");

  const entryType = classifyTemplate(template);
  const tagNote = group && normalizeText(group) !== "unassigned" ? `Tags: ${group}` : "";

  if (entryType === "WebsiteLogin") {
    const url = normalizeUrlIfBare(row[4] ?? "");
    const username = row[5] ?? "";
    let email = "";
    let password = "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);
    if (row.length >= 8) {
      email = row[6] ?? "";
      password = row[7] ?? "";
      for (let i = 8; i < row.length; i++) {
        appendExtra(extras, `Field ${i - 3}`, row[i] ?? "");
      }
    } else if (row.length === 7) {
      password = row[6] ?? "";
    }
    if (rawNote) extras.push(rawNote);
    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Web Logins",
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "WebsiteLogin",
          title,
          favorite: false,
          website: { url, username, email, password, notes: extras.join("\n") },
        },
      },
    };
  }

  if (entryType === "PaymentCard") {
    // Legacy mSecure 3/4 Credit Cards layout (verified against full 14-card export):
    // Group;Type;Title;Note;CardNumber;Expiration;Cardholder;PIN;Bank;CVV;Extra...
    const cardNumber = (row[4] ?? "").trim();
    const expiration = (row[5] ?? "").trim();
    const cardholder = (row[6] ?? "").trim();
    const pin = row[7] ?? "";
    const bankName = (row[8] ?? "").trim();
    const cvv = row[9] ?? "";
    const extras: string[] = [];
    if (tagNote) extras.push(tagNote);
    for (let i = 10; i < row.length; i++) {
      appendExtra(extras, `Field ${i - 3}`, row[i] ?? "");
    }
    if (rawNote) extras.push(rawNote);
    if (row.slice(10).some((c) => c)) warnings.push("extra_fields_in_notes");
    return {
      candidate: {
        id: `ms_${rowIndex}`,
        rowNumber: rowIndex,
        originalTemplate: template || "Credit Cards",
        ...(bankName ? { bankName } : {}),
        warnings,
        payload: {
          schemaVersion: 1,
          entryType: "PaymentCard",
          title,
          favorite: false,
          card: {
            bankId: null,
            cardholder,
            cardNumber,
            expiration,
            cvv,
            pin,
            notes: extras.join("\n"),
          },
        },
      },
    };
  }

  if (entryType === "Password") {
    const username = row[4] ?? "";
    const password = row[5] ?? "";
    if (password) {
      const extras: string[] = [];
      if (tagNote) extras.push(tagNote);
      for (let i = 6; i < row.length; i++) {
        appendExtra(extras, `Field ${i - 3}`, row[i] ?? "");
      }
      if (rawNote) extras.push(rawNote);
      return {
        candidate: {
          id: `ms_${rowIndex}`,
          rowNumber: rowIndex,
          originalTemplate: template || "Password",
          warnings,
          payload: {
            schemaVersion: 1,
            entryType: "Password",
            title,
            favorite: false,
            password: { username, password, notes: extras.join("\n") },
          },
        },
      };
    }
  }

  if (entryType === "Code") {
    const code = row[4] ?? "";
    if (code) {
      const extras: string[] = [];
      if (tagNote) extras.push(tagNote);
      for (let i = 5; i < row.length; i++) {
        appendExtra(extras, `Field ${i - 3}`, row[i] ?? "");
      }
      if (rawNote) extras.push(rawNote);
      return {
        candidate: {
          id: `ms_${rowIndex}`,
          rowNumber: rowIndex,
          originalTemplate: template || "Code",
          warnings,
          payload: {
            schemaVersion: 1,
            entryType: "Code",
            title,
            favorite: false,
            code: { code, notes: extras.join("\n") },
          },
        },
      };
    }
  }

  // Note / ID Document / Bank Account / custom templates -> SecureNote (lossless)
  const fields: MsecureParsedField[] = [];
  for (let i = 4; i < row.length; i++) {
    const v = row[i] ?? "";
    if (!v) continue;
    fields.push({ label: `Field ${i - 3}`, typeCode: null, value: v });
  }
  const tplNorm = normalizeText(template);
  if (tplNorm && tplNorm !== "note" && tplNorm !== "secure note" && tplNorm !== "заметка" && tplNorm !== "защищённая заметка") {
    warnings.push("mapped_to_secure_note");
  }
  return {
    candidate: {
      id: `ms_${rowIndex}`,
      rowNumber: rowIndex,
      originalTemplate: template || "Secure Note",
      warnings,
      payload: {
        schemaVersion: 1,
        entryType: "SecureNote",
        title,
        favorite: false,
        secureNote: { body: buildSecureNoteBody(template, group, rawNote, fields) },
      },
    },
  };
}

function tryParseCsvRows(text: string, delimiter: string): string[][] | null {
  try {
    return parseCsvRows(text, delimiter);
  } catch {
    return null;
  }
}

function isMsecureHeaderRow(row: readonly string[] | undefined): boolean {
  return row?.length === 1 && /^msecure\d*\s+csv\s+export\s+file$/i.test(row[0]!.trim());
}

function hasTypedField(row: readonly string[]): boolean {
  return row.slice(4).some((cell) => typeof parseMsecureFieldCell(cell)?.typeCode === "number");
}

/**
 * mSecure 6 writes the same labeled layout with either `,` or `;` between columns.
 * Without the header, most rows must have typed fields, so a legacy positional file with a `|8|`
 * inside one password is not mistaken for this layout.
 */
function usesLabeledSemicolons(commaRows: string[][] | null, semiRows: string[][] | null): boolean {
  if (!semiRows) return false;
  if (!isMsecureHeaderRow(semiRows[0])) {
    return semiRows.filter(hasTypedField).length * 2 > semiRows.length;
  }
  const score = (rows: string[][]) =>
    rows.filter((r) => r.length >= 4 && (hasTypedField(r) || isKnownMsecureTemplate(r[1]!))).length;
  return score(semiRows) > (commaRows ? score(commaRows) : 0);
}

/** Parses an mSecure 5/6 CSV export OR legacy mSecure 3/4 semicolon-delimited export. */
export function parseMsecureCsv(
  csvText: string,
  fileName?: string,
): MsecureParseResult | MsecureParseFailure {
  if (fileName && KNOWN_BINARY_EXT.test(fileName)) {
    return { ok: false, code: "unsupported_binary" };
  }
  if (!csvText || !csvText.trim()) {
    return { ok: false, code: "empty_file" };
  }
  if (csvText.length > MSECURE_MAX_FILE_BYTES) {
    return { ok: false, code: "file_too_large" };
  }
  if (csvText.includes("\u0000")) {
    return { ok: false, code: "unsupported_binary" };
  }

  const commaRows = tryParseCsvRows(csvText, ",");
  const semiRows = tryParseCsvRows(csvText, ";");
  const labeledSemicolons = usesLabeledSemicolons(commaRows, semiRows);
  const rows = labeledSemicolons ? semiRows : commaRows;
  if (!rows) {
    return { ok: false, code: "invalid_csv" };
  }
  if (rows.length === 0) {
    return { ok: false, code: "empty_file" };
  }

  let formatDetected: "msecure6_header" | "msecure_csv_no_header" | "msecure_legacy_semicolon" = "msecure_csv_no_header";
  let startIndex = 0;
  if (isMsecureHeaderRow(rows[0])) {
    formatDetected = "msecure6_header";
    startIndex = 1;
  }

  // Detect legacy mSecure 3/4 semicolon-delimited positional export when there is no mSecure6 header.
  if (formatDetected === "msecure_csv_no_header" && !labeledSemicolons) {
    const looksLikeCommaMsecure = rows.some((row) => {
      if (row.length < 4) return false;
      const hasFieldTuple = row.slice(4).some((cell) => parseMsecureFieldCell(cell) !== null);
      const tpl = normalizeText(row[1] ?? "");
      return hasFieldTuple || (tpl !== "" && classifyTemplate(tpl) !== "SecureNote");
    });
    if (!looksLikeCommaMsecure) {
      if (!semiRows) return { ok: false, code: "invalid_csv" };
      const looksLikeLegacySemicolon =
        semiRows.length > 0 &&
        semiRows.every((r) => r.length >= 4) &&
        semiRows.some((r) => isKnownMsecureTemplate(r[1] ?? ""));
      if (!looksLikeLegacySemicolon) {
        return { ok: false, code: "invalid_csv" };
      }
      if (semiRows.length > MSECURE_MAX_RECORDS) {
        return { ok: false, code: "too_many_records" };
      }
      const candidates: MsecureParsedCandidate[] = [];
      const rowErrors: string[] = [];
      const warningSet = new Set<string>();
      for (let i = 0; i < semiRows.length; i++) {
        const res = mapLegacySemicolonRow(semiRows[i]!, i + 1);
        if (res.error) {
          rowErrors.push(res.error);
          continue;
        }
        if (res.candidate) {
          candidates.push(withTags(res.candidate, splitTags(semiRows[i]![0] ?? "")));
          for (const w of res.candidate.warnings) warningSet.add(w);
        }
      }
      if (candidates.length === 0) return { ok: false, code: "no_records" };
      return {
        ok: true,
        formatDetected: "msecure_legacy_semicolon",
        candidates,
        warnings: Array.from(warningSet),
        rowErrors,
      };
    }
  }

  if (rows.length - startIndex > MSECURE_MAX_RECORDS) {
    return { ok: false, code: "too_many_records" };
  }

  const candidates: MsecureParsedCandidate[] = [];
  const rowErrors: string[] = [];
  const warningSet = new Set<string>();

  for (let i = startIndex; i < rows.length; i++) {
    const res = mapRowToCandidate(rows[i]!, i + 1);
    if (res.error) {
      rowErrors.push(res.error);
      continue;
    }
    if (res.candidate) {
      candidates.push(withTags(res.candidate, splitTags(rows[i]![2] ?? "", ",")));
      for (const w of res.candidate.warnings) warningSet.add(w);
    }
  }

  if (candidates.length === 0) {
    return { ok: false, code: "no_records" };
  }

  return {
    ok: true,
    formatDetected,
    candidates,
    warnings: Array.from(warningSet),
    rowErrors,
  };
}

/** Deterministic content fingerprint for exact duplicate detection (never logged or sent to UI). */
export function canonicalEntryFingerprint(
  p: vault_domain_VaultEntryPayload,
  resolvedBankName?: string,
): string {
  const norm = (s?: string) => (s ?? "").trim().toLowerCase();
  switch (p.entryType) {
    case "WebsiteLogin":
      return JSON.stringify([
        p.entryType,
        norm(p.title),
        norm(p.website?.url),
        p.website?.username ?? "",
        p.website?.email ?? "",
        p.website?.password ?? "",
        withoutTagLine(p.website?.notes),
      ]);
    case "PaymentCard":
      return JSON.stringify([
        p.entryType,
        norm(p.title),
        normalizeBankName(resolvedBankName ?? ""),
        norm(p.card?.cardholder),
        (p.card?.cardNumber ?? "").replace(/\D/g, ""),
        norm(p.card?.expiration),
        p.card?.cvv ?? "",
        p.card?.pin ?? "",
        withoutTagLine(p.card?.notes),
      ]);
    case "Password":
      return JSON.stringify([
        p.entryType,
        norm(p.title),
        p.password?.username ?? "",
        p.password?.password ?? "",
        withoutTagLine(p.password?.notes),
      ]);
    case "Code":
      return JSON.stringify([
        p.entryType,
        norm(p.title),
        p.code?.code ?? "",
        withoutTagLine(p.code?.notes),
      ]);
    case "Passport":
      return JSON.stringify([
        p.entryType,
        norm(p.title),
        (p.passport?.number ?? "").replace(/\s+/g, "").toLowerCase(),
        norm(p.passport?.passportType),
        norm(p.passport?.issuingCountry),
        norm(p.passport?.issuingAuthority),
        norm(p.passport?.issuingAuthorityCode),
        norm(p.passport?.issueDate),
        norm(p.passport?.expirationDate),
        norm(p.passport?.placeOfBirth),
      ]);
    case "SecureNote":
      return JSON.stringify([p.entryType, norm(p.title), withoutTagLine(p.secureNote?.body)]);
    case "SimpleNote":
      return JSON.stringify([p.entryType, norm(p.title), p.simpleNote?.body ?? ""]);
  }
}

function conflictKeys(p: vault_domain_VaultEntryPayload): string[] {
  const keys: string[] = [];
  const norm = (s?: string) => (s ?? "").trim().toLowerCase();
  if (p.entryType === "WebsiteLogin") {
    const url = norm(p.website?.url);
    const user = norm(p.website?.username || p.website?.email);
    if (url && user) keys.push(`login:${url}|${user}`);
  } else if (p.entryType === "PaymentCard") {
    const digits = (p.card?.cardNumber ?? "").replace(/\D/g, "");
    if (digits.length >= 12) keys.push(`card:${digits}`);
  }
  const title = norm(p.title);
  if (title) keys.push(`title:${p.entryType}:${title}`);
  return keys;
}

/**
 * Classifies parsed candidates against existing vault entries AND earlier rows in the same CSV.
 * Returns ONLY secret-free summary metadata safe to display in the UI.
 */
export function classifyMsecureCandidates(
  parsed: MsecureParseResult,
  existingPayloads: readonly vault_domain_VaultEntryPayload[],
  existingBanks: readonly MsecureExistingBank[] = [],
): {
  readonly summary: MsecurePreviewSummary;
  readonly statusesById: ReadonlyMap<string, MsecureCandidateStatus>;
} {
  const seenExact = new Set<string>();
  const seenConflicts = new Set<string>();
  const bankNameById = new Map<string, string>();
  const bankByNorm = new Map<string, MsecureExistingBank>();
  for (const b of existingBanks) {
    bankNameById.set(b.bankId, b.name);
    const norm = normalizeBankName(b.name);
    if (!norm) continue;
    const prev = bankByNorm.get(norm);
    if (!prev || (prev.archived && !b.archived)) bankByNorm.set(norm, b);
  }

  for (const ex of existingPayloads) {
    const bankName = ex.entryType === "PaymentCard" && ex.card?.bankId
      ? bankNameById.get(ex.card.bankId)
      : undefined;
    seenExact.add(canonicalEntryFingerprint(ex, bankName));
    for (const k of conflictKeys(ex)) seenConflicts.add(k);
  }

  const countsByType: Partial<Record<vault_domain_EntryType, number>> = {};
  const statusesById = new Map<string, MsecureCandidateStatus>();
  const previewCandidates: MsecurePreviewCandidate[] = [];
  const newBankNorms = new Set<string>();
  let newCount = 0;
  let duplicateCount = 0;
  let conflictCount = 0;

  for (const c of parsed.candidates) {
    const normBank = c.bankName ? normalizeBankName(c.bankName) : "";
    const matchedBank = normBank ? bankByNorm.get(normBank) : undefined;
    let fpPayload = c.payload;
    let fpBankName = c.bankName;
    if (c.payload.entryType === "PaymentCard" && c.payload.card && c.bankName && matchedBank?.archived) {
      // Match the exact archived-bank fallback persisted by commitMsecureImport.
      const notes = [c.payload.card.notes, `Bank: ${c.bankName}`].filter(Boolean).join("\n");
      fpPayload = { ...c.payload, card: { ...c.payload.card, bankId: null, notes } };
      fpBankName = undefined;
    }
    const fp = canonicalEntryFingerprint(fpPayload, fpBankName);
    const cKeys = conflictKeys(c.payload);
    let status: MsecureCandidateStatus = "new";
    if (seenExact.has(fp) || (c.earlierPayload && seenExact.has(canonicalEntryFingerprint(c.earlierPayload)))) {
      status = "duplicate";
      duplicateCount++;
    } else if (cKeys.some((k) => seenConflicts.has(k))) {
      status = "conflict";
      conflictCount++;
    } else {
      newCount++;
    }

    if (status === "new" && normBank && !matchedBank) {
      newBankNorms.add(normBank);
    }

    seenExact.add(fp);
    for (const k of cKeys) seenConflicts.add(k);

    countsByType[c.payload.entryType] = (countsByType[c.payload.entryType] ?? 0) + 1;
    statusesById.set(c.id, status);
    previewCandidates.push({
      id: c.id,
      title: c.payload.title,
      entryType: c.payload.entryType,
      originalTemplate: c.originalTemplate,
      status,
      ...(c.bankName ? { bankName: c.bankName } : {}),
      warnings: c.warnings,
    });
  }

  return {
    statusesById,
    summary: {
      totalParsed: parsed.candidates.length,
      newCount,
      duplicateCount,
      conflictCount,
      newBankCount: newBankNorms.size,
      countsByType,
      warnings: parsed.warnings,
      rowErrors: parsed.rowErrors,
      formatDetected: parsed.formatDetected,
      candidates: previewCandidates,
    },
  };
}
