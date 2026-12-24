import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyMsecureCandidates,
  parseCsvRows,
  parseMsecureCsv,
  parseMsecureFieldCell,
} from "../web/src/adapters/msecureImport.ts";

test("mSecure CSV: handles mSecure6 header, Title|id, pipes in passwords, BOM, CRLF, multiline notes", () => {
  const csv = [
    "\uFEFFmSecure6 CSV export file",
    'GitHub|410001,Login,"work,dev","Line 1\nLine 2",Website|2|github.com,Username|7|alice@example.com,Password|8|  pa||ss|word!  ,2FA Note|0|recovery-42',
    'Банковская|410002,Кредитная карта,Финансы,Основная,Номер карты|12|4532 0151 1283 0366,Держатель|0|АЛИСА,Срок|11|08/29,CVV|9|012,PIN|9|0042',
  ].join("\r\n");

  const parsed = parseMsecureCsv(csv, "export.csv");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.formatDetected, "msecure6_header");
  assert.equal(parsed.candidates.length, 2);

  const login = parsed.candidates[0]!.payload;
  assert.equal(login.entryType, "WebsiteLogin");
  assert.equal(login.title, "GitHub");
  assert.equal(login.website?.url, "https://github.com");
  assert.equal(login.website?.username, "alice@example.com");
  // Double pipe unescaped to single pipe; raw single pipe beyond split 2 preserved; spaces NOT trimmed.
  assert.equal(login.website?.password, "  pa|ss|word!  ");
  assert.ok(login.website?.notes.includes("2FA Note: recovery-42"));
  assert.deepEqual(parsed.candidates[0]!.tagNames, ["work", "dev"]);
  assert.equal(login.website?.notes.includes("Tags:"), false);
  assert.ok(login.website?.notes.includes("Line 1\nLine 2"));

  const card = parsed.candidates[1]!.payload;
  assert.equal(card.entryType, "PaymentCard");
  assert.equal(card.title, "Банковская");
  assert.equal(card.card?.cardNumber, "4532 0151 1283 0366");
  assert.equal(card.card?.cardholder, "АЛИСА");
  assert.equal(card.card?.expiration, "08/29");
  assert.equal(card.card?.cvv, "012");
  // Leading zeros preserved.
  assert.equal(card.card?.pin, "0042");
});

test("mSecure CSV: unknown templates and passport with extras map to SecureNote, never SimpleNote", () => {
  const csv = [
    "My Bank,Bank Account,Personal,,Routing|6|123456,Account|6|000999",
    "My Passport,Passport,,Extra note,Number|0|1234 567890",
    "Clean Passport,Passport,,,Number|0|4500 123456,Country|0|Russia",
    "Safe PIN,PIN,,,PIN Code|9|0007",
    ",CustomThing,,,FieldA|0|secret-val",
  ].join("\n");

  const parsed = parseMsecureCsv(csv);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.candidates.length, 5);

  assert.equal(parsed.candidates[0]!.payload.entryType, "SecureNote");
  assert.ok(parsed.candidates[0]!.payload.secureNote?.body.includes("Account: 000999"));

  assert.equal(parsed.candidates[1]!.payload.entryType, "SecureNote");
  assert.ok(parsed.candidates[1]!.payload.secureNote?.body.includes("1234 567890"));
  assert.ok(parsed.candidates[1]!.payload.secureNote?.body.includes("Extra note"));

  assert.equal(parsed.candidates[2]!.payload.entryType, "Passport");
  assert.equal(parsed.candidates[2]!.payload.passport?.number, "4500 123456");

  assert.equal(parsed.candidates[3]!.payload.entryType, "Code");
  assert.equal(parsed.candidates[3]!.payload.code?.code, "0007");

  assert.equal(parsed.candidates[4]!.payload.entryType, "SecureNote");
  assert.equal(parsed.candidates[4]!.payload.title, "CustomThing");

  for (const c of parsed.candidates) {
    assert.notEqual(c.payload.entryType, "SimpleNote");
  }
});

test("mSecure CSV: classifies duplicates, conflicts, and leaks zero secrets in preview summary", () => {
  const csv = [
    "Example,Login,,,Website|2|https://example.com,Username|7|bob,Password|8|TOP-SECRET-1",
    "Example,Login,,,Website|2|https://example.com,Username|7|bob,Password|8|TOP-SECRET-1",
    "Example,Login,,,Website|2|https://example.com,Username|7|bob,Password|8|DIFFERENT-SECRET",
  ].join("\n");

  const parsed = parseMsecureCsv(csv);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const { summary } = classifyMsecureCandidates(parsed, []);
  assert.equal(summary.totalParsed, 3);
  assert.equal(summary.newCount, 1);
  assert.equal(summary.duplicateCount, 1);
  assert.equal(summary.conflictCount, 1);

  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes("TOP-SECRET-1"), false);
  assert.equal(serialized.includes("DIFFERENT-SECRET"), false);
});

test("mSecure CSV: rejects binary backups, empty files, and malformed quotes", () => {
  assert.deepEqual(parseMsecureCsv("anything", "backup.msim"), { ok: false, code: "unsupported_binary" });
  assert.deepEqual(parseMsecureCsv("abc\u0000def", "export.csv"), { ok: false, code: "unsupported_binary" });
  assert.deepEqual(parseMsecureCsv("   \n  "), { ok: false, code: "empty_file" });
  assert.deepEqual(parseMsecureCsv('Broken,Login,,"unterminated'), { ok: false, code: "invalid_csv" });
  // Arbitrary 2-column CSV without mSecure header is rejected.
  assert.deepEqual(parseMsecureCsv("Name,Value\nFoo,Bar\n"), { ok: false, code: "invalid_csv" });
  assert.equal(parseMsecureFieldCell("no-pipes"), null);
  // Leading pipe in password value after numeric type delimiter is preserved.
  assert.deepEqual(parseMsecureFieldCell("Password|8||abc"), { label: "Password", typeCode: 8, value: "|abc" });
  assert.deepEqual(parseMsecureFieldCell("Password|8|a||b|c"), { label: "Password", typeCode: 8, value: "a|b|c" });
  assert.deepEqual(parseCsvRows('a,"b,c","d""e"\n'), [["a", "b,c", 'd"e']]);
});

test("mSecure CSV: ambiguous type 9 field on card stays in notes instead of guessing CVV/PIN", () => {
  const csv = "mSecure6 CSV export file\nTest Card,Credit Card,,,Card Number|12|4532015112830366,MysteryCode|9|1234";
  const parsed = parseMsecureCsv(csv, "card.csv");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const card = parsed.candidates[0]!.payload;
  assert.equal(card.entryType, "PaymentCard");
  assert.equal(card.card?.cvv, "");
  assert.equal(card.card?.pin, "");
  assert.ok(card.card?.notes.includes("MysteryCode: 1234"));
});

test("mSecure legacy semicolon format (mSecure 3/4): parses positional EN/RU templates losslessly", () => {
  const csv = [
    "Unassigned;Заметка;Инструкция;Первая строка\\nВторая строка",
    "Trading;Web Logins;Брокер;Заметка;https://broker.example;12345;alice@example.com;  s3cr3t!  ",
    "Unassigned;Web Logins;Портал;; ;user01;;pass-02",
    "Unassigned;Credit Cards;Main Card;Travel;4532 0151 1283 0366;8/29;ALICE DOE;0042;Nordic Bank;017;",
    "Unassigned;ID Document;Паспорт;Кем выдан;4500 123456;01.02.2020;Отдел УФМС;01.02.2030",
  ].join("\r\n");

  const parsed = parseMsecureCsv(csv, "legacy.csv");
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.formatDetected, "msecure_legacy_semicolon");
  assert.equal(parsed.candidates.length, 5);
  assert.equal(parsed.rowErrors.length, 0);

  const note = parsed.candidates[0]!.payload;
  assert.equal(note.entryType, "SecureNote");
  assert.equal(note.title, "Инструкция");
  assert.ok(note.secureNote?.body.includes("Первая строка\nВторая строка"));
  assert.equal(note.secureNote?.body.includes("Tags: Unassigned"), false);

  const login = parsed.candidates[1]!.payload;
  assert.equal(login.entryType, "WebsiteLogin");
  assert.equal(login.website?.url, "https://broker.example");
  assert.equal(login.website?.username, "12345");
  assert.equal(login.website?.email, "alice@example.com");
  assert.equal(login.website?.password, "  s3cr3t!  ");
  assert.deepEqual(parsed.candidates[1]!.tagNames, ["Trading"]);
  assert.equal(login.website?.notes.includes("Tags:"), false);
  assert.equal(parsed.candidates[0]!.tagNames, undefined);

  const card = parsed.candidates[3]!;
  assert.equal(card.payload.entryType, "PaymentCard");
  assert.equal(card.payload.card?.cardNumber, "4532 0151 1283 0366");
  assert.equal(card.payload.card?.expiration, "8/29");
  assert.equal(card.payload.card?.cardholder, "ALICE DOE");
  assert.equal(card.payload.card?.pin, "0042");
  assert.equal(card.payload.card?.cvv, "017");
  assert.equal(card.bankName, "Nordic Bank");
  assert.equal(card.payload.card?.notes.includes("Bank:"), false);
  assert.ok(card.payload.card?.notes.includes("Travel"));

  const idDoc = parsed.candidates[4]!.payload;
  assert.equal(idDoc.entryType, "SecureNote");
  assert.ok(idDoc.secureNote?.body.includes("4500 123456"));
  assert.ok(idDoc.secureNote?.body.includes("Отдел УФМС"));

  // Arbitrary semicolon CSV with unknown templates is rejected.
  assert.deepEqual(parseMsecureCsv("col1;col2;col3;col4\na;b;c;d\n"), { ok: false, code: "invalid_csv" });
});
