import type { vault_domain_EntryType } from "../../../generated/ak0/ClientCore/ClientCore.ts";

/** Minimal structural view of I18nController used by entry forms (type-only; no runtime import). */
export interface EntryLocaleSource {
  getLocale(): "en" | "ru";
}

const EN = {
  type_WebsiteLogin: "Website login",
  type_PaymentCard: "Payment card",
  type_Password: "Password",
  type_SecureNote: "Secure note",
  type_Code: "Code",
  type_Passport: "Passport",
  type_SimpleNote: "Simple note",
  url: "URL",
  username: "Username",
  usernameOptional: "Username (optional)",
  email: "Email",
  password: "Password",
  notes: "Notes",
  bank: "Bank",
  archivedSuffix: "(Archived)",
  noBank: "— No bank —",
  bankUnavailable: "Bank unavailable",
  cardholder: "Cardholder",
  cardNumber: "Card number",
  expiration: "Expiration",
  expirationMmYy: "Expiration (MM/YY)",
  cvv: "CVV",
  pin: "PIN",
  secureNote: "Secure note",
  note: "Note",
  code: "Code",
  seriesNumber: "Series and number",
  passportType: "Type",
  issuingCountry: "Issuing country",
  issuingAuthority: "Issuing authority",
  authorityCode: "Authority code",
  issueDate: "Issue date",
  expirationDate: "Expiration date",
  placeOfBirth: "Place of birth",
  title: "Title",
  favorite: "Favorite",
  openWebsite: "Open website",
  edit: "Edit",
  resumeDraft: "Resume draft",
  delete: "Delete",
  close: "Close",
  reveal: "Reveal",
  hide: "Hide",
  copy: "Copy",
  deleteWarning: "Delete this entry? This cannot be undone.",
  deleteConfirm: "Delete entry",
  deleteDraftWarning: "The entry will be deleted from all devices after synchronization; the draft will be deleted only from this device; the account on the website will not change; this cannot be undone.",
  deleteDraftConfirm: "Delete entry and draft",
  passwordHistory: "Password history",
  bankDeleteWarning: "We will check cards and drafts on this device before deleting this bank. This cannot be undone.",
  bankDeleteConfirm: "Delete bank",
  cancel: "Cancel",
  newHeading: "New {type}",
  editHeading: "Edit {type}",
  outdatedBanner: "This entry was changed on another device.",
  reloadDiscard: "Discard my edits and reload",
  saveAnyway: "Save anyway",
  deletedBanner: "This entry was deleted on another device.",
  saveAsNew: "Save as new",
  discard: "Discard",
  save: "Save",
  saving: "Saving…",
  retrySave: "Retry saving",
  cancelEdit: "Cancel",
  generate: "Generate",
  ocrTitle: "Scan card",
  ocrNote: "CVV and PIN are never scanned; enter them manually. Images are not kept.",
  cardSide: "Card side",
  frontSide: "Front side",
  backSide: "Back side",
  scanCamera: "Scan with camera",
  cameraStarting: "Opening camera…",
  cameraAim: "Fit the whole card in the frame and wait for the text to come into focus.",
  cameraCapture: "Capture card",
  cameraError: "Camera unavailable. Check camera access, choose a photo or enter the details manually.",
  ocrSuggestions: "Suggestions to check: {parts}",
  ocrScanning: "Recognizing card text…",
  ocrFailed: "Could not scan this image. Try again or fill the fields manually.",
  ocrNone: "Nothing recognized reliably. Fill the fields manually.",
  applySuggestions: "Apply suggestions",
  discardSuggestions: "Discard suggestions",
  errTitle: "Enter a title.",
  errPassword: "Enter a password.",
  errCode: "Enter a code.",
  banksTitle: "Banks",
  bankNamePlaceholder: "Bank name",
  addBank: "Add bank",
  rename: "Rename",
  archive: "Archive",
  restore: "Restore",
  archived: "Archived",
  active: "Active",
} as const;

export type EntryLabelKey = keyof typeof EN;

const RU: Record<EntryLabelKey, string> = {
  type_WebsiteLogin: "Вход на сайт",
  type_PaymentCard: "Банковская карта",
  type_Password: "Пароль",
  type_SecureNote: "Защищённая заметка",
  type_Code: "Код",
  type_Passport: "Паспорт",
  type_SimpleNote: "Заметка",
  url: "Адрес сайта",
  username: "Имя пользователя",
  usernameOptional: "Имя пользователя (необязательно)",
  email: "Эл. почта",
  password: "Пароль",
  notes: "Заметки",
  bank: "Банк",
  archivedSuffix: "(в архиве)",
  noBank: "— Без банка —",
  bankUnavailable: "Банк недоступен",
  cardholder: "Держатель карты",
  cardNumber: "Номер карты",
  expiration: "Срок действия",
  expirationMmYy: "Срок действия (ММ/ГГ)",
  cvv: "CVV",
  pin: "PIN",
  secureNote: "Защищённая заметка",
  note: "Заметка",
  code: "Код",
  seriesNumber: "Серия и номер",
  passportType: "Тип",
  issuingCountry: "Страна выдачи",
  issuingAuthority: "Кем выдан",
  authorityCode: "Код подразделения",
  issueDate: "Дата выдачи",
  expirationDate: "Действителен до",
  placeOfBirth: "Место рождения",
  title: "Название",
  favorite: "Избранное",
  openWebsite: "Открыть сайт",
  edit: "Изменить",
  resumeDraft: "Продолжить черновик",
  delete: "Удалить",
  close: "Закрыть",
  reveal: "Показать",
  hide: "Скрыть",
  copy: "Копировать",
  deleteWarning: "Удалить эту запись? Действие нельзя отменить.",
  deleteConfirm: "Удалить запись",
  deleteDraftWarning: "Запись удалится со всех устройств после синхронизации; черновик удалится только с этого устройства; аккаунт на сайте не изменится; отменить нельзя.",
  deleteDraftConfirm: "Удалить запись и черновик",
  passwordHistory: "История паролей",
  bankDeleteWarning: "Перед удалением проверим карты и черновики на этом устройстве. Отменить удаление нельзя.",
  bankDeleteConfirm: "Удалить банк",
  cancel: "Отмена",
  newHeading: "Новая запись: {type}",
  editHeading: "Изменение: {type}",
  outdatedBanner: "Эта запись была изменена на другом устройстве.",
  reloadDiscard: "Отменить мои правки и обновить",
  saveAnyway: "Всё равно сохранить",
  deletedBanner: "Эта запись была удалена на другом устройстве.",
  saveAsNew: "Сохранить как новую",
  discard: "Отменить",
  save: "Сохранить",
  saving: "Сохранение…",
  retrySave: "Повторить сохранение",
  cancelEdit: "Отмена",
  generate: "Сгенерировать",
  ocrTitle: "Сканировать карту",
  ocrNote: "CVV и PIN никогда не распознаются — введите их вручную. Изображения не сохраняются.",
  cardSide: "Сторона карты",
  frontSide: "Лицевая сторона",
  backSide: "Обратная сторона",
  scanCamera: "Сканировать камерой",
  cameraStarting: "Открываем камеру…",
  cameraAim: "Поместите карту целиком в рамку и дождитесь, пока текст станет чётким.",
  cameraCapture: "Снять карту",
  cameraError: "Камера недоступна. Проверьте доступ к камере, выберите фото или введите данные вручную.",
  ocrSuggestions: "Проверьте предложения: {parts}",
  ocrScanning: "Распознаём данные карты…",
  ocrFailed: "Не удалось распознать снимок. Попробуйте снова или заполните поля вручную.",
  ocrNone: "Ничего не распознано надёжно. Заполните поля вручную.",
  applySuggestions: "Применить предложения",
  discardSuggestions: "Отклонить предложения",
  errTitle: "Введите название.",
  errPassword: "Введите пароль.",
  errCode: "Введите код.",
  banksTitle: "Банки",
  bankNamePlaceholder: "Название банка",
  addBank: "Добавить банк",
  rename: "Переименовать",
  archive: "В архив",
  restore: "Восстановить",
  archived: "В архиве",
  active: "Активен",
};

export type EntryTranslate = (key: EntryLabelKey, vars?: Readonly<Record<string, string>>) => string;

export function entryTranslator(i18n?: EntryLocaleSource): EntryTranslate {
  const dict: Record<EntryLabelKey, string> = i18n?.getLocale() === "ru" ? RU : EN;
  return (key, vars) => {
    const tpl = dict[key] ?? EN[key];
    if (!vars) return tpl;
    return tpl.replace(/\{(\w+)\}/g, (_, k: string) => (vars[k] !== undefined ? vars[k] : `{${k}}`));
  };
}

export function localizedEntryType(t: vault_domain_EntryType, i18n?: EntryLocaleSource): string {
  return entryTranslator(i18n)(`type_${t}` as EntryLabelKey);
}

/** Display-only: 10-digit RU internal passport "SSSSNNNNNN" → "SSSS NNNNNN". Other values unchanged. */
export function formatPassportSeriesNumber(raw: string): string {
  const compact = raw.replace(/\s+/g, "");
  if (/^\d{10}$/.test(compact)) return `${compact.slice(0, 4)} ${compact.slice(4)}`;
  return raw;
}

/** Display/initial-value: group ASCII digits into 4-digit blocks separated by spaces; leave non-numeric text unchanged. */
export function formatCardNumber(raw: string): string {
  if (!/^[\d\s\-\u2010-\u2015]+$/.test(raw)) return raw;
  const digits = raw.replace(/\D/g, "");
  if (!digits) return raw;
  return digits.replace(/(\d{4})(?=\d)/g, "$1 ");
}

export interface CardNumberInputEdit {
  readonly value: string;
  readonly selectionStart: number | null;
  readonly selectionEnd: number | null;
}

/**
 * Input formatter: keeps ASCII digits grouped into 4-digit blocks separated by spaces,
 * preserving caret/selection positions across inserted/removed spaces and ignored non-digits.
 */
export function formatCardNumberInput(
  rawValue: string,
  selectionStart: number | null,
  selectionEnd: number | null,
  opts?: { readonly inputType?: string },
): CardNumberInputEdit {
  const digits = rawValue.replace(/\D/g, "");
  const formatted = digits.replace(/(\d{4})(?=\d)/g, "$1 ");

  const mapPos = (rawPos: number | null): number | null => {
    if (rawPos === null) return null;
    const clamped = Math.max(0, Math.min(rawPos, rawValue.length));
    let digitsBefore = 0;
    for (let i = 0; i < clamped; i++) {
      const code = rawValue.charCodeAt(i);
      if (code >= 48 && code <= 57) digitsBefore++;
    }
    if (digitsBefore === 0) return 0;
    return digitsBefore + Math.floor((digitsBefore - 1) / 4);
  };

  let nextStart = mapPos(selectionStart);
  let nextEnd = mapPos(selectionEnd);

  // When pressing forward Delete right before a formatting space (e.g. "1234| 5678"),
  // step the caret across the space so repeated Delete never stalls.
  if (
    opts?.inputType === "deleteContentForward" &&
    nextStart !== null &&
    nextStart === nextEnd &&
    formatted[nextStart] === " "
  ) {
    nextStart += 1;
    nextEnd += 1;
  }

  return { value: formatted, selectionStart: nextStart, selectionEnd: nextEnd };
}
