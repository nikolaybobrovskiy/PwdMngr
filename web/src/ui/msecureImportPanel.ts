import type { vault_domain_EntryType } from "../../../generated/ak0/ClientCore/ClientCore.ts";
import { MSECURE_MAX_FILE_BYTES, type MsecurePreviewSummary } from "../adapters/msecureImport.ts";
import type { I18nController } from "../i18n/messages.ts";
import { el } from "./entryForms.ts";
import { localizedEntryType } from "./entryLabels.ts";

/**
 * Local-only mSecure CSV import panel.
 * Flow: intro (instructions + warning + file picker) -> preview (counts + checkboxes,
 * zero secrets!) -> importing (progress) -> done (summary + delete-CSV reminder).
 */

export interface MsecureImportPanelHandle {
  readonly element: HTMLElement;
  showPreviewResult(res: {
    readonly ok: boolean;
    readonly sessionId?: string;
    readonly summary?: MsecurePreviewSummary;
    readonly code?: string;
  }): void;
  showProgress(done: number, total: number): void;
  showCommitResult(res: {
    readonly ok: boolean;
    readonly imported: number;
    readonly skipped: number;
    readonly failed: number;
    readonly remaining?: number;
    readonly banksCreated?: number;
    readonly failedTitles?: readonly string[];
    readonly cancelled?: boolean;
    readonly stoppedByLock: boolean;
    readonly code?: string;
  }): void;
  /** Clears session state and requests active import cancellation on lock/sign-out/close. */
  dispose(): void;
}

type Step = "intro" | "parsing" | "preview" | "importing" | "done";

export function renderMsecureImportPanel(opts: {
  readonly i18n: I18nController;
  readonly onPreviewCsv: (csvText: string, fileName?: string) => void;
  readonly onCommitImport: (sessionId: string, selectedIds: readonly string[]) => void;
  readonly onCancelSession: (sessionId?: string) => void;
  readonly onCancelImport: (sessionId: string) => void;
  readonly onOpenBackup: () => void;
  readonly onClose: () => void;
}): MsecureImportPanelHandle {
  const { i18n } = opts;
  const ru = () => i18n.getLocale() === "ru";
  const t = (en: string, ruText: string) => (ru() ? ruText : en);

  const root = el("section", { className: "msecure-import-panel" });
  let step: Step = "intro";
  let disposed = false;
  let sessionId: string | null = null;
  let cancelling = false;
  let summary: MsecurePreviewSummary | null = null;
  let selectedIds = new Set<string>();
  let errorText = "";
  let progressDone = 0;
  let progressTotal = 0;
  let progressTextEl: HTMLParagraphElement | null = null;
  let commitResult: {
    readonly ok: boolean;
    readonly imported: number;
    readonly skipped: number;
    readonly failed: number;
    readonly remaining?: number;
    readonly banksCreated?: number;
    readonly failedTitles?: readonly string[];
    readonly cancelled?: boolean;
    readonly stoppedByLock: boolean;
    readonly code?: string;
  } | null = null;

  const errorMessage = (code?: string): string => {
    switch (code) {
      case "empty_file":
        return t("The selected file is empty.", "Выбранный файл пуст.");
      case "file_too_large":
        return t("The file is too large (limit 10 MB).", "Файл слишком большой (лимит 10 МБ).");
      case "unsupported_binary":
        return t(
          "Encrypted mSecure backups (.msim / .msb) cannot be imported directly. Export a CSV file from mSecure first.",
          "Зашифрованные бэкапы mSecure (.msim / .msb) нельзя импортировать напрямую. Сначала экспортируйте CSV в mSecure.",
        );
      case "too_many_records":
        return t("Too many records in one CSV (limit 5000).", "Слишком много записей в одном CSV (лимит 5000).");
      case "invalid_encoding":
        return t("The file is not valid UTF-8 text. Re-export the CSV from mSecure as UTF-8.", "Файл не в кодировке UTF-8. Переэкспортируйте CSV из mSecure в UTF-8.");
      case "invalid_csv":
        return t("Could not parse the CSV file. Check that it is a valid UTF-8 export from mSecure.", "Не удалось разобрать CSV-файл. Убедитесь, что это корректный UTF-8 экспорт из mSecure.");
      case "no_records":
        return t("No records were found in this CSV file.", "В этом CSV-файле не найдено записей.");
      case "vault_locked":
        return t("The vault is locked. Unlock it and select the file again.", "Хранилище заблокировано. Разблокируйте его и выберите файл снова.");
      case "no_import_session":
        return t("The import session expired. Please select the CSV file again.", "Сессия импорта истекла. Выберите CSV-файл снова.");
      default:
        return t("Could not process the CSV file.", "Не удалось обработать CSV-файл.");
    }
  };

  const warningLabel = (w: string): string => {
    switch (w) {
      case "missing_title_fallback":
        return t("Missing title replaced with template name", "Пустое название заменено именем типа");
      case "unstructured_field_preserved":
        return t("Unrecognized field preserved verbatim in notes", "Нестандартное поле сохранено в заметках без изменений");
      case "extra_fields_in_notes":
        return t("Extra fields moved to notes with their original labels", "Дополнительные поля перенесены в заметки с исходными названиями");
      case "mapped_to_secure_note":
        return t("Unknown/unsupported template saved as a Secure note", "Неподдерживаемый шаблон сохранён как защищённая заметка");
      case "passport_extras_to_secure_note":
        return t("Passport with extra fields saved as a Secure note to prevent data loss", "Паспорт с дополнительными полями сохранён как защищённая заметка без потерь");
      default:
        return w;
    }
  };

  const statusLabel = (s: "new" | "duplicate" | "conflict"): string => {
    if (s === "duplicate") return t("Duplicate", "Дубликат");
    if (s === "conflict") return t("Review", "Проверить");
    return t("New", "Новая");
  };

  const formatProgressText = (done: number, total: number): string =>
    t(
      `Encrypting and saving records: ${done} / ${total}`,
      `Шифрование и сохранение записей: ${done} / ${total}`,
    );

  const render = (): void => {
    if (disposed) return;
    progressTextEl = null;
    root.dataset.step = step;
    root.replaceChildren();

    if (step !== "importing" && step !== "parsing") {
      const closeBtn = el("button", { text: t("Back to profile", "Назад в профиль") });
      closeBtn.dataset.icon = "back";
      closeBtn.onclick = () => {
        if (sessionId) {
          opts.onCancelSession(sessionId);
          sessionId = null;
        }
        opts.onClose();
      };
      root.append(closeBtn);
    }
    root.append(el("h2", { text: t("Import from mSecure", "Импорт из mSecure") }));

    if (errorText) {
      const err = el("p", { className: "msecure-error", text: errorText });
      err.setAttribute("role", "alert");
      root.append(err);
    }

    if (step === "intro") {
      const warn = el("p", {
        className: "msecure-warning",
        text: t(
          "An mSecure CSV export is unencrypted plaintext. After importing, delete the CSV file (including the Recycle Bin and cloud folders). We recommend creating a backup first.",
          "CSV-экспорт mSecure не зашифрован. После импорта удалите файл (включая корзину и облачные папки). Перед импортом рекомендуем сделать резервную копию.",
        ),
      });
      root.append(warn);

      const backupBtn = el("button", { text: t("Create backup first", "Сначала сделать резервную копию") });
      backupBtn.onclick = () => opts.onOpenBackup();
      root.append(backupBtn);

      const how = el("div", { className: "msecure-steps" });
      how.append(
        el("h3", { text: t("How to export CSV from mSecure", "Как выгрузить CSV из mSecure") }),
        el("p", {
          className: "muted",
          text: t(
            "Windows: open All Items → gear icon → Backups → Export Data to CSV File. Mac: File → Export → CSV.",
            "Windows: откройте «Все записи» → значок шестерёнки → Backups → Export Data to CSV File. Mac: File → Export → CSV.",
          ),
        }),
        el("p", {
          className: "muted",
          text: t(
            "Parsing happens locally inside the vault worker. The CSV is never uploaded or saved in browser storage. Attachments and password history are not included in CSV exports.",
            "Разбор выполняется локально в воркере хранилища. Файл не загружается на сервер и не сохраняется в браузере. Вложения и история паролей не входят в CSV-экспорт.",
          ),
        }),
      );
      root.append(how);

      const pickerLabel = el("label", { className: "msecure-picker" });
      pickerLabel.append(el("span", { text: t("Choose mSecure CSV file", "Выберите CSV-файл mSecure") }));
      const fileInput = document.createElement("input");
      fileInput.type = "file";
      fileInput.accept = ".csv,text/csv";
      fileInput.dataset.ms = "file";
      fileInput.onchange = async () => {
        const file = fileInput.files?.[0];
        if (!file || disposed) return;
        if (file.size > MSECURE_MAX_FILE_BYTES) {
          errorText = errorMessage("file_too_large");
          fileInput.value = "";
          render();
          return;
        }
        errorText = "";
        step = "parsing";
        render();
        try {
          const buf = await file.arrayBuffer();
          const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
          if (disposed) return;
          opts.onPreviewCsv(text, file.name);
        } catch {
          errorText = errorMessage("invalid_encoding");
          step = "intro";
          render();
        } finally {
          fileInput.value = "";
        }
      };
      pickerLabel.append(fileInput);
      root.append(pickerLabel);
      return;
    }

    if (step === "parsing") {
      root.append(el("p", { className: "muted", text: t("Analyzing CSV locally…", "Локальный анализ CSV…") }));
      return;
    }

    if (step === "preview" && summary) {
      const box = el("div", { className: "msecure-summary" });
      box.append(
        el("strong", {
          text: t(
            `Found ${summary.totalParsed} records`,
            `Найдено записей: ${summary.totalParsed}`,
          ),
        }),
      );
      const countsList = el("ul", { className: "msecure-counts" });
      for (const [entryType, count] of Object.entries(summary.countsByType) as [vault_domain_EntryType, number][]) {
        if (!count) continue;
        countsList.append(
          el("li", { text: `${localizedEntryType(entryType, i18n)} — ${count}` }),
        );
      }
      box.append(countsList);
      const newBanksPart = summary.newBankCount > 0
        ? t(` · New banks: ${summary.newBankCount}`, ` · Новых банков: ${summary.newBankCount}`)
        : "";
      box.append(
        el("p", {
          className: "muted",
          text: t(
            `New: ${summary.newCount} · Duplicates (skipped by default): ${summary.duplicateCount} · Review conflicts: ${summary.conflictCount}${newBanksPart}`,
            `Новых: ${summary.newCount} · Дубликатов (пропускаются по умолчанию): ${summary.duplicateCount} · Требуют проверки: ${summary.conflictCount}${newBanksPart}`,
          ),
        }),
      );
      root.append(box);

      if (summary.warnings.length > 0) {
        const wList = el("ul", { className: "msecure-warnings-list" });
        for (const w of summary.warnings) wList.append(el("li", { text: warningLabel(w) }));
        root.append(wList);
      }
      if (summary.rowErrors.length > 0) {
        root.append(
          el("p", {
            className: "msecure-error",
            text: t(
              `Skipped ${summary.rowErrors.length} malformed rows.`,
              `Пропущено повреждённых строк: ${summary.rowErrors.length}.`,
            ),
          }),
        );
      }

      const confirmBtn = el("button", {
        className: "primary msecure-confirm",
        text: t(`Import ${selectedIds.size} records`, `Импортировать записей: ${selectedIds.size}`),
      });
      confirmBtn.dataset.ms = "confirm";
      confirmBtn.disabled = selectedIds.size === 0 || !sessionId;
      confirmBtn.onclick = () => {
        if (!sessionId || selectedIds.size === 0 || disposed) return;
        const sid = sessionId;
        const ids = Array.from(selectedIds);
        cancelling = false;
        progressDone = 0;
        progressTotal = ids.length;
        step = "importing";
        render();
        opts.onCommitImport(sid, ids);
      };

      const cancelBtn = el("button", { text: t("Cancel", "Отмена") });
      cancelBtn.onclick = () => {
        if (sessionId) {
          opts.onCancelSession(sessionId);
          sessionId = null;
        }
        summary = null;
        selectedIds.clear();
        errorText = "";
        step = "intro";
        render();
      };

      const actions = el("div", { className: "msecure-actions" });
      actions.append(confirmBtn, cancelBtn);
      root.append(actions);

      root.append(
        el("p", {
          className: "muted",
          text: t(
            "Preview shows only titles and types — passwords, PINs, CVVs, and card numbers stay hidden.",
            "Предпросмотр показывает только названия и типы — пароли, PIN, CVV и номера карт скрыты.",
          ),
        }),
      );

      const list = el("ul", { className: "msecure-list" });
      for (const c of summary.candidates) {
        const li = el("li", { className: "msecure-item" });
        li.dataset.status = c.status;
        const lbl = el("label", { className: "msecure-item-label" });
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.disabled = c.status === "duplicate";
        cb.checked = selectedIds.has(c.id);
        cb.onchange = () => {
          if (cb.checked) selectedIds.add(c.id);
          else selectedIds.delete(c.id);
          confirmBtn.textContent = t(`Import ${selectedIds.size} records`, `Импортировать записей: ${selectedIds.size}`);
          confirmBtn.disabled = selectedIds.size === 0 || !sessionId;
        };
        const meta = el("span", { className: "msecure-item-copy" });
        meta.append(
          el("strong", { text: c.title }),
          el("small", {
            className: "muted",
            text: `${localizedEntryType(c.entryType, i18n)} · ${statusLabel(c.status)}`,
          }),
        );
        lbl.append(cb, meta);
        li.append(lbl);
        list.append(li);
      }
      root.append(list);
      return;
    }

    if (step === "importing") {
      progressTextEl = el("p", {
        text: formatProgressText(progressDone, progressTotal),
      });
      progressTextEl.dataset.ms = "progress";
      root.append(progressTextEl);

      root.append(
        el("p", {
          className: "muted",
          text: t(
            "Cancelling stops after the current record. Already saved records stay and will be skipped as duplicates if you import again.",
            "Отмена остановит импорт после текущей записи. Уже сохранённые записи останутся и при повторном импорте будут пропущены как дубликаты.",
          ),
        }),
      );

      const cancelImportBtn = el("button", {
        className: "danger msecure-cancel-import",
        text: cancelling
          ? t("Cancelling…", "Отмена…")
          : t("Cancel import", "Отменить импорт"),
      });
      cancelImportBtn.dataset.ms = "cancel-import";
      cancelImportBtn.disabled = cancelling || !sessionId;
      cancelImportBtn.onclick = () => {
        if (cancelling || !sessionId || disposed) return;
        cancelling = true;
        cancelImportBtn.disabled = true;
        cancelImportBtn.textContent = t("Cancelling…", "Отмена…");
        opts.onCancelImport(sessionId);
      };
      root.append(cancelImportBtn);
      return;
    }

    if (step === "done" && commitResult) {
      const box = el("div", { className: "msecure-summary" });
      const heading = commitResult.stoppedByLock
        ? t("Import paused because the vault locked", "Импорт остановлен из-за блокировки хранилища")
        : commitResult.cancelled
          ? t("Import cancelled", "Импорт отменён")
          : commitResult.ok
            ? t("Import finished", "Импорт завершён")
            : commitResult.imported > 0
              ? t("Import finished with errors", "Импорт завершён с ошибками")
              : t("Import failed", "Импорт не выполнен");
      const remainingPart = commitResult.remaining && commitResult.remaining > 0
        ? t(` · Remaining: ${commitResult.remaining}`, ` · Осталось: ${commitResult.remaining}`)
        : "";
      const banksPart = commitResult.banksCreated && commitResult.banksCreated > 0
        ? t(` · Banks created: ${commitResult.banksCreated}`, ` · Создано банков: ${commitResult.banksCreated}`)
        : "";
      box.append(
        el("strong", { text: heading }),
        el("p", {
          text: t(
            `Imported: ${commitResult.imported} · Skipped: ${commitResult.skipped} · Failed: ${commitResult.failed}${banksPart}${remainingPart}`,
            `Импортировано: ${commitResult.imported} · Пропущено: ${commitResult.skipped} · Ошибок: ${commitResult.failed}${banksPart}${remainingPart}`,
          ),
        }),
      );
      if (commitResult.cancelled) {
        box.append(
          el("p", {
            className: "muted",
            text: t(
              "Already imported records have been kept. You can import the same CSV again to continue.",
              "Уже импортированные записи сохранены. Можно импортировать тот же CSV снова, чтобы продолжить.",
            ),
          }),
        );
      }
      if (commitResult.failedTitles && commitResult.failedTitles.length > 0) {
        const failList = el("ul", { className: "msecure-warnings-list" });
        for (const title of commitResult.failedTitles) failList.append(el("li", { text: title }));
        box.append(
          el("p", {
            className: "muted",
            text: t("Entries that could not be saved:", "Записи, которые не удалось сохранить:"),
          }),
          failList,
        );
      }
      root.append(box);
      if (commitResult.ok) {
        root.append(
          el("p", {
            className: "msecure-warning",
            text: t(
              "Now delete the unencrypted CSV file from your downloads, Recycle Bin, and any cloud-synced folders.",
              "Теперь удалите незашифрованный CSV-файл из загрузок, корзины и облачных папок.",
            ),
          }),
        );
      }
      const doneBtn = el("button", { className: "primary", text: t("Done", "Готово") });
      doneBtn.onclick = () => opts.onClose();
      root.append(doneBtn);
    }
  };

  render();

  return {
    element: root,
    showPreviewResult(res) {
      if (disposed) return;
      if (!res.ok || !res.sessionId || !res.summary) {
        sessionId = null;
        summary = null;
        selectedIds.clear();
        errorText = errorMessage(res.code);
        step = "intro";
        render();
        return;
      }
      sessionId = res.sessionId;
      summary = res.summary;
      selectedIds = new Set(
        res.summary.candidates.filter((c) => c.status === "new").map((c) => c.id),
      );
      errorText = "";
      step = "preview";
      render();
    },
    showProgress(done, total) {
      if (disposed || step !== "importing") return;
      progressDone = done;
      progressTotal = total;
      // Update text in place so the Cancel button DOM node is never replaced mid-click.
      if (progressTextEl) {
        progressTextEl.textContent = formatProgressText(progressDone, progressTotal);
      }
    },
    showCommitResult(res) {
      if (disposed) return;
      commitResult = res;
      cancelling = false;
      sessionId = null;
      summary = null;
      selectedIds.clear();
      step = "done";
      render();
    },
    dispose() {
      disposed = true;
      if (sessionId) {
        if (step === "importing") opts.onCancelImport(sessionId);
        else opts.onCancelSession(sessionId);
        sessionId = null;
      }
      cancelling = false;
      progressTextEl = null;
      summary = null;
      selectedIds.clear();
      root.replaceChildren();
    },
  };
}
