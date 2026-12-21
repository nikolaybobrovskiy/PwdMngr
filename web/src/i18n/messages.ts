import type { KeyValueStorageLike } from "../adapters/profile.ts";
import type { vault_domain_EntryType } from "../../../generated/ak0/ClientCore/ClientCore.ts";

/**
 * Full offline English & Russian localization (zero external scripts or fetches).
 * Follows device language by default with per-device manual override.
 * Changing display language NEVER alters user vault text or backup file contents.
 */

export type LocalePreference = "system" | "en" | "ru";
export type ResolvedLocale = "en" | "ru";

const LOCALE_KEY = "pwdmngr:v1:locale";

export function detectDeviceLocale(navLang?: string): ResolvedLocale {
  const raw =
    navLang ?? (typeof navigator !== "undefined" ? navigator.language : "en") ?? "en";
  return raw.toLowerCase().startsWith("ru") ? "ru" : "en";
}

const EN = {
  appTitle: "PwdMngr — Private Offline Vault",
  notConnected: "Not connected. Sign in or register with an invite.",
  notConnectedStaging: "Not connected. Synthetic test data only.",
  masterPassPlaceholder: "Master password",
  onlineAuthSummary: "Online Sign-In / Invite Register (Multi-Device)",
  usernamePlaceholder: "Username (e.g. demo-admin)",
  inviteTokenPlaceholder: "Invite token (only for new registration)",
  onlineSignInBtn: "Online sign in",
  registerInviteBtn: "Register with invite",
  timersPanelTitle: "Auto-Lock Timeouts (B12 / R7)",
  idleTimeoutLabel: "Idle timeout",
  backgroundTimeoutLabel: "Background timeout",
  privacyCurtain: "Vault hidden — return to resume",
  bootstrapBtn: "Bootstrap Synthetic Account",
  unlockBtn: "Unlock",
  lockBtn: "Lock",
  online: "Online",
  offline: "Offline",
  syncNow: "Sync now",
  banksBtn: "Banks",
  backupBtn: "Backup & Restore",
  timersBtn: "Timers",
  diagnosticsBtn: "Diagnostics",
  signOutBtn: "Sign out",
  languageLabel: "Language",
  themeLabel: "Theme",
  langSystem: "System",
  langEn: "English",
  langRu: "Русский",
  themeSystem: "System",
  themeLight: "Light",
  themeDark: "Dark",
  searchPlaceholder: "Search titles, domains, usernames, banks, last 4 digits, simple notes…",
  allTypes: "All types",
  favoritesOnly: "Favorites only",
  newEntry: "New entry",
  entriesHeading: "Entries",
  recentHeading: "Recent",
  draftsHeading: "Unfinished drafts ({count})",
  openBtn: "Open",
  openDraftBtn: "Open draft",
  closeBtn: "Close",
  cancelBtn: "Cancel",
  saveBtn: "Save",
  editBtn: "Edit",
  deleteBtn: "Delete",
  copyBtn: "Copy",
  revealBtn: "Reveal",
  hideBtn: "Hide",
  openWebsiteBtn: "Open website",
  resumeDraftBtn: "Resume draft",
  tabLockBlocked: "Another tab or window already holds the unlocked vault. Lock or close it first.",
  singleAccountBlocked: "Another account already exists in this browser profile. Sign out first.",
  restoreReadOnlyNotice: "Checking whether restore completed. Reconnect to continue.",
  draftOutdatedWarn: "This entry was changed on another device.",
  draftDeletedWarn: "This entry was deleted on another device.",
  discardAndReload: "Discard my edits and reload",
  saveAnyway: "Save anyway",
  saveAsNew: "Save as new",
  discardBtn: "Discard",
  signOutTitle: "Sign out and remove local vault?",
  signOutCounts: "Unsynced changes: {outbox} · Unfinished drafts: {drafts}. Removing the local vault permanently loses work not saved elsewhere.",
  signOutDiscardBtn: "Sign out and discard",
  backupReminderText: "Saved changes have not been backed up for {days} days.",
  backupNowBtn: "Back up now",
  remindLaterBtn: "Remind me later (1 week)",
  backupPanelTitle: "Backups & Online Restore",
  lastBackupDate: "Last confirmed backup: {date}",
  lastRestoreDate: "Last restore: {date}",
  restoreSourceDate: "Restored backup created: {date}",
  never: "Never",
  exportSectionTitle: "Export backup (offline)",
  exportOtherDeviceNote: "This snapshot includes all saved local entries and banks (excluding drafts and sync queues). Another device may have newer unsynced changes.",
  exportEncryptedMode: "Encrypted JSON (recommended)",
  exportPlaintextMode: "Plaintext JSON (unencrypted)",
  plaintextWarningText: "I understand plaintext backups store all passwords and secrets unencrypted and anyone with the file can read them.",
  freshMasterPasswordLabel: "Current master password (required to authorize)",
  backupFilePasswordLabel: "Backup file password (15–128 chars, uppercase, digit, symbol)",
  backupFilePasswordConfirmLabel: "Confirm backup file password",
  exportNowBtn: "Create backup file",
  confirmSavedPrompt: "Did you save the downloaded backup file? Starting a download does not confirm a backup.",
  confirmSavedBtn: "Yes, I saved the file",
  validateSectionTitle: "Validate backup offline & restore online",
  chooseBackupFile: "Choose JSON backup file",
  backupDecryptPasswordLabel: "Backup file password (for encrypted files)",
  validateOfflineBtn: "Validate offline",
  validatedSummary: "Valid backup (format v{ver}, {kind}) · Created: {date} · Entries: {entries} · Banks: {banks} ({archived} archived)",
  backupKindEncrypted: "encrypted",
  backupKindPlaintext: "plaintext",
  restoreLossWarning: "This replaces your vault on all devices. Drafts and unsynced changes not in this backup will be lost, including on devices currently offline.",
  restoreLossAck: "I understand this permanently replaces my vault on all devices.",
  restoreOnlineBtn: "Restore vault online",
  restoreRevisionChangedWarn: "Your vault changed on another device while preparing the restore.",
  restoreAnywayBtn: "Restore anyway",
  restoreSucceeded: "Vault restored to generation {gen}.",
  restoreCancelled: "Restore cancelled. Your existing vault was kept intact.",
  diagnosticsTitle: "Local Diagnostics (never uploaded)",
  diagnosticsPrivacyNote: "Technical metadata only — zero passwords, keys, vault contents, entry IDs, or account/device identifiers.",
  copyDiagnosticsBtn: "Copy diagnostics",
  copiedNotice: "Copied {label}",
  // Entry types
  type_WebsiteLogin: "Website login",
  type_PaymentCard: "Payment card",
  type_Password: "Password",
  type_SecureNote: "Secure note",
  type_Code: "Code",
  type_Passport: "Passport",
  type_SimpleNote: "Simple note",
  // Strength ratings
  strength_very_weak: "Very weak",
  strength_weak: "Weak",
  strength_fair: "Fair",
  strength_strong: "Strong",
  strength_very_strong: "Very strong",
  // Error / notification codes
  err_passwords_do_not_match: "Backup passwords do not match.",
  err_password_policy_failed: "Password must be 15–128 characters with uppercase, digit, and symbol.",
  err_password_blocklisted: "Password contains a common weak pattern.",
  err_fresh_auth_failed: "Master password verification failed.",
  err_plaintext_warning_required: "Please confirm the plaintext warning before exporting.",
  err_invalid_json: "File is not valid JSON.",
  err_not_pwdmngr_backup: "File is not a PwdMngr backup.",
  err_unsupported_future_version: "Backup uses a newer format version than this app supports. Please update the app.",
  err_invalid_format_version: "Invalid backup format version.",
  err_wrong_backup_password_or_corrupt: "Wrong backup password or corrupted/tampered backup file.",
  err_dangling_bank_reference: "Backup contains a card referencing a missing bank.",
  err_duplicate_entry_id: "Backup contains duplicate entry IDs.",
  err_duplicate_bank_id: "Backup contains duplicate bank IDs.",
  err_offline_restore_not_allowed: "Restore requires an active internet connection.",
  err_edits_blocked: "Edits are currently blocked.",
  err_bank_archived: "Archived banks cannot be selected for new cards.",
  // Gate 2: Offline Card OCR & A14/A15 Device Authentication
  deviceAuthBtn: "Device auth",
  unlockDeviceAuthBtn: "Unlock with device auth",
  exportWithDeviceAuthBtn: "Export with device auth",
  deviceAuthTitle: "Optional Device Authentication (A14 / A15)",
  deviceAuthStatusEnrolled: "Status: Enabled on this device ({platform})",
  deviceAuthStatusOff: "Status: Off (master password only)",
  deviceAuthUnverifiedNote: "Unavailable or unverified on this browser/platform ({reason}). Master password unlock remains available.",
  deviceAuthPinDisclosure: "I understand this OS may accept a device PIN instead of biometrics, and passing it permits offline vault unlock and backup export on this device.",
  deviceAuthEnableBtn: "Enable device authentication",
  deviceAuthDisableBtn: "Disable device authentication",
  scanCardHeading: "Offline card scan (Latin / Cyrillic)",
  scanCardPhotoBtn: "Scan photo (front / back)",
  scanCardCameraBtn: "Scan with camera",
  ocrSuggestionHeading: "Unconfirmed OCR suggestions (review before saving)",
  ocrApplyBtn: "Apply suggestions",
  ocrDiscardBtn: "Discard suggestions",
  ocrManualCvvPinNote: "CVV and PIN are never scanned and must be entered manually. Images are discarded immediately.",
  ocrNoMatchNote: "No high-confidence card fields recognized. Uncertain fields were left blank.",
  err_device_auth_not_allowed_for_action: "Device authentication cannot be used for this action; enter your master password.",
  err_device_auth_unverified_environment: "Device authentication is only available on verified platforms.",
  err_device_auth_not_enrolled: "Device authentication is not enabled on this device.",
  err_device_auth_pin_disclosure_required: "Please confirm the OS PIN disclosure before enabling device authentication.",
  err_device_auth_enroll_cancelled: "Device authentication setup was cancelled or the vault locked.",
  err_device_auth_enrolled: "Device authentication enabled on this device.",
  err_device_auth_disabled: "Device authentication disabled on this device.",
  err_os_check_cancelled: "OS authentication check was cancelled.",
  err_prf_unsupported: "This authenticator does not support offline WebAuthn PRF key derivation.",
  err_ocr_photo_rejected_locked: "Photo discarded because the vault locked before selection finished.",
  err_account_not_found: "Account not found.",
  err_invalid_credentials: "Invalid username or master password.",
  err_account_disabled: "This account has been disabled by an administrator.",
  err_invalid_username: "Please enter a valid username.",
  err_username_too_short: "Username is too short.",
  err_username_too_long: "Username is too long.",
  err_username_invalid_chars: "Username contains unsupported characters.",
  err_username_taken: "This username is already taken.",
  err_invalid_token: "Invalid invite token.",
  err_invite_not_found: "Invite token not found.",
  err_invite_expired: "This invite token has expired.",
  err_invite_cancelled: "This invite token was cancelled.",
  err_invite_already_used: "This invite token has already been used.",
  err_unwrap_vault_key_failed: "Master password did not unlock the account key.",
  err_kdf_derive_failed: "Key derivation failed.",
  err_invalid_register_body: "Please fill in username, invite token, and password.",
  err_invalid_login_body: "Please fill in username and master password.",
} as const;

export type MessageKey = keyof typeof EN;

const RU: Record<MessageKey, string> = {
  appTitle: "PwdMngr — Личное офлайн-хранилище",
  notConnected: "Нет подключения. Войдите или зарегистрируйтесь по приглашению.",
  notConnectedStaging: "Нет подключения. Только синтетические тестовые данные.",
  masterPassPlaceholder: "Мастер-пароль",
  onlineAuthSummary: "Онлайн-вход / Регистрация по приглашению (несколько устройств)",
  usernamePlaceholder: "Имя пользователя (например, demo-admin)",
  inviteTokenPlaceholder: "Токен приглашения (только для регистрации)",
  onlineSignInBtn: "Войти онлайн",
  registerInviteBtn: "Зарегистрироваться по приглашению",
  timersPanelTitle: "Таймеры автоблокировки (B12 / R7)",
  idleTimeoutLabel: "Таймер бездействия",
  backgroundTimeoutLabel: "Таймер в фоне",
  privacyCurtain: "Хранилище скрыто — вернитесь, чтобы продолжить",
  bootstrapBtn: "Создать тестовый аккаунт",
  unlockBtn: "Разблокировать",
  lockBtn: "Заблокировать",
  online: "В сети",
  offline: "Офлайн",
  syncNow: "Синхронизировать",
  banksBtn: "Банки",
  backupBtn: "Резервные копии",
  timersBtn: "Таймеры",
  diagnosticsBtn: "Диагностика",
  signOutBtn: "Выйти",
  languageLabel: "Язык",
  themeLabel: "Тема",
  langSystem: "Системный",
  langEn: "English",
  langRu: "Русский",
  themeSystem: "Системная",
  themeLight: "Светлая",
  themeDark: "Тёмная",
  searchPlaceholder: "Поиск по названиям, доменам, логинам, банкам, последним 4 цифрам, заметкам…",
  allTypes: "Все типы",
  favoritesOnly: "Только избранное",
  newEntry: "Новая запись",
  entriesHeading: "Записи",
  recentHeading: "Недавние",
  draftsHeading: "Незавершённые черновики ({count})",
  openBtn: "Открыть",
  openDraftBtn: "Открыть черновик",
  closeBtn: "Закрыть",
  cancelBtn: "Отмена",
  saveBtn: "Сохранить",
  editBtn: "Изменить",
  deleteBtn: "Удалить",
  copyBtn: "Копировать",
  revealBtn: "Показать",
  hideBtn: "Скрыть",
  openWebsiteBtn: "Открыть сайт",
  resumeDraftBtn: "Продолжить черновик",
  tabLockBlocked: "Хранилище уже разблокировано в другой вкладке или окне. Сначала заблокируйте или закройте её.",
  singleAccountBlocked: "В этом профиле браузера уже есть другой аккаунт. Сначала выполните выход.",
  restoreReadOnlyNotice: "Проверяем, завершилось ли восстановление. Подключитесь к сети для продолжения.",
  draftOutdatedWarn: "Эта запись была изменена на другом устройстве.",
  draftDeletedWarn: "Эта запись была удалена на другом устройстве.",
  discardAndReload: "Отбросить мои правки и обновить",
  saveAnyway: "Сохранить всё равно",
  saveAsNew: "Сохранить как новую",
  discardBtn: "Удалить черновик",
  signOutTitle: "Выйти и удалить локальное хранилище?",
  signOutCounts: "Неотправленных изменений: {outbox} · Незавершённых черновиков: {drafts}. Удаление локального хранилища безвозвратно удалит несохранённые данные.",
  signOutDiscardBtn: "Выйти и удалить",
  backupReminderText: "Сохранённые изменения не попадали в резервную копию уже {days} дн.",
  backupNowBtn: "Сделать копию",
  remindLaterBtn: "Напомнить через неделю",
  backupPanelTitle: "Резервные копии и восстановление",
  lastBackupDate: "Последняя подтверждённая копия: {date}",
  lastRestoreDate: "Последнее восстановление: {date}",
  restoreSourceDate: "Дата создания восстановленного файла: {date}",
  never: "Нет",
  exportSectionTitle: "Экспорт резервной копии (офлайн)",
  exportOtherDeviceNote: "Снимок включает все сохранённые локальные записи и банки (без черновиков и очередей синхронизации). На другом устройстве могут быть более новые изменения.",
  exportEncryptedMode: "Зашифрованный JSON (рекомендуется)",
  exportPlaintextMode: "Открытый JSON (без шифрования)",
  plaintextWarningText: "Я понимаю, что открытый файл хранит все пароли и секреты без шифрования и доступен любому, кто получит файл.",
  freshMasterPasswordLabel: "Текущий мастер-пароль (для подтверждения)",
  backupFilePasswordLabel: "Пароль файла копии (15–128 символов, заглавная буква, цифра, символ)",
  backupFilePasswordConfirmLabel: "Повторите пароль файла копии",
  exportNowBtn: "Создать файл копии",
  confirmSavedPrompt: "Вы сохранили загруженный файл копии? Начало загрузки ещё не подтверждает сохранение.",
  confirmSavedBtn: "Да, файл сохранён",
  validateSectionTitle: "Проверка копии офлайн и восстановление онлайн",
  chooseBackupFile: "Выберите JSON-файл резервной копии",
  backupDecryptPasswordLabel: "Пароль файла копии (для зашифрованных файлов)",
  validateOfflineBtn: "Проверить офлайн",
  validatedSummary: "Копия корректна (формат v{ver}, {kind}) · Создана: {date} · Записей: {entries} · Банков: {banks} (в архиве: {archived})",
  backupKindEncrypted: "зашифрованная",
  backupKindPlaintext: "открытая",
  restoreLossWarning: "Это заменит ваше хранилище на всех устройствах. Черновики и несинхронизированные изменения вне этой копии будут утрачены, включая устройства офлайн.",
  restoreLossAck: "Я понимаю, что хранилище будет полностью заменено на всех устройствах.",
  restoreOnlineBtn: "Восстановить онлайн",
  restoreRevisionChangedWarn: "Хранилище изменилось на другом устройстве во время подготовки восстановления.",
  restoreAnywayBtn: "Восстановить всё равно",
  restoreSucceeded: "Хранилище восстановлено (поколение {gen}).",
  restoreCancelled: "Восстановление отменено. Прежние данные сохранены.",
  diagnosticsTitle: "Локальная диагностика (не отправляется)",
  diagnosticsPrivacyNote: "Только технические сведения — без паролей, ключей, записей, идентификаторов записей, аккаунта или устройства.",
  copyDiagnosticsBtn: "Скопировать диагностику",
  copiedNotice: "Скопировано: {label}",
  type_WebsiteLogin: "Вход на сайт",
  type_PaymentCard: "Банковская карта",
  type_Password: "Пароль",
  type_SecureNote: "Защищённая заметка",
  type_Code: "Код",
  type_Passport: "Паспорт",
  type_SimpleNote: "Простая заметка",
  strength_very_weak: "Очень слабый",
  strength_weak: "Слабый",
  strength_fair: "Средний",
  strength_strong: "Надёжный",
  strength_very_strong: "Очень надёжный",
  err_passwords_do_not_match: "Пароли файла резервной копии не совпадают.",
  err_password_policy_failed: "Пароль должен содержать 15–128 символов, заглавную букву, цифру и спецсимвол.",
  err_password_blocklisted: "Пароль содержит распространённую слабую комбинацию.",
  err_fresh_auth_failed: "Неверный мастер-пароль.",
  err_plaintext_warning_required: "Подтвердите предупреждение об открытом формате.",
  err_invalid_json: "Файл не является корректным JSON.",
  err_not_pwdmngr_backup: "Файл не является резервной копией PwdMngr.",
  err_unsupported_future_version: "Резервная копия создана в более новой версии формата. Обновите приложение.",
  err_invalid_format_version: "Некорректная версия формата резервной копии.",
  err_wrong_backup_password_or_corrupt: "Неверный пароль резервной копии или повреждённый файл.",
  err_dangling_bank_reference: "В копии есть карта со ссылкой на отсутствующий банк.",
  err_duplicate_entry_id: "В копии обнаружены дублирующиеся идентификаторы записей.",
  err_duplicate_bank_id: "В копии обнаружены дублирующиеся идентификаторы банков.",
  err_offline_restore_not_allowed: "Для восстановления требуется подключение к сети.",
  err_edits_blocked: "Редактирование сейчас заблокировано.",
  err_bank_archived: "Архивный банк нельзя выбрать для новой карты.",
  deviceAuthBtn: "Вход по устройству",
  unlockDeviceAuthBtn: "Разблокировать устройством",
  exportWithDeviceAuthBtn: "Экспорт по проверке устройства",
  deviceAuthTitle: "Аутентификация устройства (A14 / A15)",
  deviceAuthStatusEnrolled: "Статус: включена на этом устройстве ({platform})",
  deviceAuthStatusOff: "Статус: отключена (только мастер-пароль)",
  deviceAuthUnverifiedNote: "Недоступно или не проверено в этой среде ({reason}). Вход по мастер-паролю работает всегда.",
  deviceAuthPinDisclosure: "Я понимаю, что ОС может принять PIN-код устройства вместо биометрии, и успешная проверка разрешит офлайн-разблокировку и экспорт копии на этом устройстве.",
  deviceAuthEnableBtn: "Включить аутентификацию устройства",
  deviceAuthDisableBtn: "Отключить аутентификацию устройства",
  scanCardHeading: "Офлайн-сканирование карты (латиница / кириллица)",
  scanCardPhotoBtn: "Сканировать фото (обе стороны)",
  scanCardCameraBtn: "Сканировать камерой",
  ocrSuggestionHeading: "Неподтверждённые подсказки OCR (проверьте перед сохранением)",
  ocrApplyBtn: "Применить подсказки",
  ocrDiscardBtn: "Отбросить подсказки",
  ocrManualCvvPinNote: "CVV и PIN никогда не сканируются и вводятся вручную. Изображения удаляются немедленно.",
  ocrNoMatchNote: "Надёжные поля карты не распознаны. Неуверенные поля оставлены пустыми.",
  err_device_auth_not_allowed_for_action: "Аутентификация устройства запрещена для этого действия; введите мастер-пароль.",
  err_device_auth_unverified_environment: "Аутентификация устройства доступна только на проверенных платформах.",
  err_device_auth_not_enrolled: "Аутентификация устройства не включена на этом устройстве.",
  err_device_auth_pin_disclosure_required: "Подтвердите уведомление о PIN-коде устройства перед включением.",
  err_device_auth_enroll_cancelled: "Настройка аутентификации устройства отменена или хранилище было заблокировано.",
  err_device_auth_enrolled: "Аутентификация устройства включена.",
  err_device_auth_disabled: "Аутентификация устройства отключена.",
  err_os_check_cancelled: "Проверка устройства ОС отменена.",
  err_prf_unsupported: "Этот аутентификатор не поддерживает офлайн-вывод ключа WebAuthn PRF.",
  err_ocr_photo_rejected_locked: "Фото отброшено, так как хранилище было заблокировано до завершения выбора.",
  err_account_not_found: "Аккаунт не найден.",
  err_invalid_credentials: "Неверное имя пользователя или мастер-пароль.",
  err_account_disabled: "Этот аккаунт отключён администратором.",
  err_invalid_username: "Введите корректное имя пользователя.",
  err_username_too_short: "Имя пользователя слишком короткое.",
  err_username_too_long: "Имя пользователя слишком длинное.",
  err_username_invalid_chars: "Имя пользователя содержит недопустимые символы.",
  err_username_taken: "Это имя пользователя уже занято.",
  err_invalid_token: "Некорректный токен приглашения.",
  err_invite_not_found: "Токен приглашения не найден.",
  err_invite_expired: "Срок действия приглашения истёк.",
  err_invite_cancelled: "Это приглашение было отменено.",
  err_invite_already_used: "Это приглашение уже использовано.",
  err_unwrap_vault_key_failed: "Мастер-пароль не подошёл к ключу хранилища.",
  err_kdf_derive_failed: "Ошибка вычисления ключа.",
  err_invalid_register_body: "Заполните имя пользователя, токен приглашения и пароль.",
  err_invalid_login_body: "Заполните имя пользователя и мастер-пароль.",
};

const DICTIONARIES: Record<ResolvedLocale, Record<MessageKey, string>> = { en: EN, ru: RU };

export class I18nController {
  private readonly storage: KeyValueStorageLike;
  private readonly getDeviceLang: () => string;
  private preference: LocalePreference;

  constructor(opts?: {
    readonly storage?: KeyValueStorageLike;
    readonly getDeviceLang?: () => string;
  }) {
    if (opts?.storage) {
      this.storage = opts.storage;
    } else if (typeof globalThis.localStorage !== "undefined") {
      this.storage = globalThis.localStorage;
    } else {
      const mem = new Map<string, string>();
      this.storage = {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => {
          mem.set(k, v);
        },
        removeItem: (k) => {
          mem.delete(k);
        },
      };
    }
    this.getDeviceLang =
      opts?.getDeviceLang ?? (() => (typeof navigator !== "undefined" ? navigator.language : "en"));

    const saved = this.storage.getItem(LOCALE_KEY);
    this.preference = saved === "en" || saved === "ru" || saved === "system" ? saved : "system";
  }

  getPreference(): LocalePreference {
    return this.preference;
  }

  getLocale(): ResolvedLocale {
    if (this.preference === "en" || this.preference === "ru") return this.preference;
    return detectDeviceLocale(this.getDeviceLang());
  }

  setPreference(pref: LocalePreference): ResolvedLocale {
    this.preference = pref;
    this.storage.setItem(LOCALE_KEY, pref);
    return this.getLocale();
  }

  t(key: MessageKey, vars?: Readonly<Record<string, string | number>>): string {
    const template = DICTIONARIES[this.getLocale()][key] ?? EN[key];
    if (!vars) return template;
    return template.replace(/\{(\w+)\}/g, (_, k: string) =>
      vars[k] !== undefined ? String(vars[k]) : `{${k}}`,
    );
  }

  entryTypeLabel(entryType: vault_domain_EntryType): string {
    return this.t(`type_${entryType}` as MessageKey);
  }

  translateError(code: string): string {
    const exactKey = `err_${code}` as MessageKey;
    if (exactKey in EN) return this.t(exactKey);
    const lowerKey = `err_${code.toLowerCase()}` as MessageKey;
    if (lowerKey in EN) return this.t(lowerKey);
    return code;
  }

  formatDate(isoUtc: string | null | undefined): string {
    if (!isoUtc) return this.t("never");
    const d = new Date(isoUtc);
    if (Number.isNaN(d.getTime())) return isoUtc;
    const loc = this.getLocale() === "ru" ? "ru-RU" : "en-US";
    try {
      return new Intl.DateTimeFormat(loc, {
        dateStyle: "medium",
        timeStyle: "short",
      }).format(d);
    } catch {
      return isoUtc;
    }
  }
}
