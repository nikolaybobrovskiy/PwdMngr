import { detectInstallPlatform, getAppInstallController, type AppInstallState } from "../adapters/appInstall.ts";
import {
  checkUpdate,
  installUpdate,
  isUpdateCandidateValid,
  registerAppWorker,
  runningVersion,
  type ReadyUpdate,
  type UpdateResult,
} from "../adapters/appUpdate.ts";

export function renderAboutPanel(opts: {
  locale: "ru" | "en";
  online: boolean;
  initialReady?: ReadyUpdate | null;
  onUpdateChecked?: (result: UpdateResult) => void;
  onDefer?: (build: string) => void;
  onClose: () => void;
  beforeRestart: () => Promise<boolean>;
  onRestartFailed?: () => void;
}) {
  const t = (en: string, ru: string) => opts.locale === "ru" ? ru : en;
  const root = document.createElement("section");
  root.className = "about-panel";
  function add<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, css = "") {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = css;
    root.append(node);
    return node;
  }
  const back = add("button", t("Close", "Закрыть"), "about-close");
  add("h2", t("About", "О приложении"));
  add("strong", "PwdMngr", "about-brand");
  add("p", `${t("Running build", "Текущая сборка")}: ${runningVersion()}`, "muted about-version");
  add("p", t("A private vault for passwords, cards and notes. Saved entries are available offline.",
    "Личное хранилище паролей, карт и заметок. Сохранённые записи доступны и без интернета."), "muted");
  add("h3", t("Updates", "Обновления"));
  const status = add("p", "", "about-status");
  status.setAttribute("role", "status");
  const check = add("button", t("Check for updates", "Проверить обновления"), "primary about-check");
  const restart = add("button", t("Lock and restart", "Заблокировать и перезапустить"), "primary about-restart");
  const later = add("button", t("Later", "Позже"), "about-later");
  let online = opts.online, disposed = false, applying = false, revision = 0;
  let result: UpdateResult | null = null;
  function render(state: string) {
    root.dataset.update = state;
    status.textContent = state === "offline" ? t("Reconnect to check for updates.", "Для проверки подключитесь к сети.")
      : state === "checking" ? t("Checking for updates…", "Проверяем обновления…")
      : state === "current" ? t("The app is up to date.", "Установлена актуальная версия.")
      : state === "ready" ? t("An update is ready. Restarting will lock the vault.", "Обновление готово. При перезапуске хранилище заблокируется.")
      : state === "applying" ? t("Locking the vault…", "Блокируем хранилище…")
      : state === "failed" ? t("Could not check or apply the update. Try again.", "Не удалось проверить или применить обновление. Повторите попытку.") : "";
    restart.hidden = later.hidden = state !== "ready";
    check.hidden = !restart.hidden;
    check.disabled = !online || state === "checking" || applying;
    back.disabled = applying;
  }
  back.onclick = () => { if (!disposed && !applying) opts.onClose(); };
  later.onclick = () => {
    if (disposed || applying) return;
    if (result?.state === "ready") opts.onDefer?.(result.build);
    opts.onClose();
  };
  check.onclick = async () => {
    if (disposed || check.disabled || check.hidden) return;
    const id = ++revision;
    render("checking");
    const checked = await checkUpdate(await registerAppWorker());
    if (disposed || id !== revision) return;
    result = checked;
    opts.onUpdateChecked?.(checked);
    render(checked.state);
  };
  restart.onclick = async () => {
    if (disposed || applying || !online || result?.state !== "ready") return;
    applying = true;
    render("applying");
    const ok = await installUpdate(result, navigator.serviceWorker, opts.beforeRestart);
    if (disposed) return;
    if (ok) { window.location.reload(); return; }
    applying = false;
    result = null;
    opts.onUpdateChecked?.({ state: "failed" });
    render("failed");
    opts.onRestartFailed?.();
  };
  const installHeading = add("h3", t("Install as app", "Установить как приложение"));
  const installNote = add("p", "", "muted about-install-note");
  const installBtn = add("button", t("Install app", "Установить приложение"), "about-install");
  let unsubscribeInstall: (() => void) | null = null;
  const installCtrl = getAppInstallController();
  const installPlatform = detectInstallPlatform(
    typeof navigator !== "undefined"
      ? (navigator as { readonly userAgentData?: { readonly platform?: string }; readonly userAgent?: string })
      : undefined,
  );
  const renderInstall = (st: AppInstallState) => {
    const hideManualOther = st === "manual" && installPlatform === "other";
    const hideAll = st === "standalone" || hideManualOther;
    installHeading.hidden = hideAll;
    installNote.hidden = hideAll;
    installBtn.hidden = st !== "available";
    if (st === "available") {
      installNote.textContent = installPlatform === "windows"
        ? t(
          "Launch PwdMngr in its own window from the Start menu or taskbar, without browser tabs.",
          "Запускайте PwdMngr в отдельном окне из меню «Пуск» или панели задач, без вкладок браузера.",
        )
        : t(
          "Launch PwdMngr in its own window without browser tabs.",
          "Запускайте PwdMngr в отдельном окне без вкладок браузера.",
        );
    } else if (st === "installed") {
      installNote.textContent = installPlatform === "windows"
        ? t(
          "App installed. You can open PwdMngr from the Start menu or taskbar.",
          "Приложение установлено. PwdMngr можно запускать из меню «Пуск» или панели задач.",
        )
        : t(
          "App installed. You can open PwdMngr from your home screen or app list.",
          "Приложение установлено. PwdMngr можно запускать с главного экрана или из списка приложений.",
        );
    } else if (st === "manual" && installPlatform === "windows") {
      installNote.textContent = t(
        "In Edge: menu (⋯) → Apps → Install this site as an app. In Chrome: use the install icon in the address bar or menu (⋮) → Cast, save, and share → Install page as app.",
        "В Edge: меню (⋯) → «Приложения» → «Установить этот сайт как приложение». В Chrome: значок установки в адресной строке или меню (⋮) → «Транслировать, сохранить и поделиться» → «Установить страницу как приложение».",
      );
    } else if (st === "manual" && installPlatform === "ios") {
      installNote.textContent = t(
        "In Safari: tap Share → Add to Home Screen.",
        "В Safari: нажмите «Поделиться» → «На экран „Домой“».",
      );
    }
  };
  if (installCtrl) {
    unsubscribeInstall = installCtrl.subscribe(renderInstall);
    installBtn.onclick = async () => {
      if (disposed || installBtn.hidden) return;
      installBtn.disabled = true;
      try {
        await installCtrl.prompt();
      } finally {
        installBtn.disabled = false;
      }
    };
  } else {
    renderInstall("standalone");
  }
  const initialReady = opts.initialReady && isUpdateCandidateValid(opts.initialReady) ? opts.initialReady : null;
  if (online && initialReady) {
    result = initialReady;
    render("ready");
  } else {
    render(online ? "idle" : "offline");
  }
  return {
    element: root,
    setOnline(value: boolean) {
      if (disposed || applying || value === online) return;
      online = value;
      revision++;
      result = null;
      render(online ? "idle" : "offline");
    },
    setReadyUpdate(candidate: ReadyUpdate | null) {
      if (disposed || applying || !online || root.dataset.update === "checking") return;
      if (candidate && isUpdateCandidateValid(candidate)) {
        result = candidate;
        render("ready");
      } else if (result?.state === "ready" && !isUpdateCandidateValid(result)) {
        result = null;
        render("idle");
      }
    },
    dispose() {
      disposed = true;
      revision++;
      result = null;
      unsubscribeInstall?.();
      unsubscribeInstall = null;
      root.replaceChildren();
    },
  };
}
