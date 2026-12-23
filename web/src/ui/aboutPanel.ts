import { checkUpdate, installUpdate, registerAppWorker, runningVersion, type UpdateResult } from "../adapters/appUpdate.ts";

export function renderAboutPanel(opts: {
  locale: "ru" | "en";
  online: boolean;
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
  back.onclick = later.onclick = () => { if (!disposed && !applying) opts.onClose(); };
  check.onclick = async () => {
    if (disposed || check.disabled || check.hidden) return;
    const id = ++revision;
    render("checking");
    const checked = await checkUpdate(await registerAppWorker());
    if (disposed || id !== revision) return;
    result = checked;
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
    render("failed");
    opts.onRestartFailed?.();
  };
  render(online ? "idle" : "offline");
  return {
    element: root,
    setOnline(value: boolean) {
      if (disposed || applying || value === online) return;
      online = value;
      revision++;
      result = null;
      render(online ? "idle" : "offline");
    },
    dispose() { disposed = true; revision++; result = null; root.replaceChildren(); },
  };
}
