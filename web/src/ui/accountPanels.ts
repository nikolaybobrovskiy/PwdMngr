import type { AccessPanel, AccessPanelOptions, DeviceItem } from "../access.ts";

type Locale = "ru" | "en";
const text = (locale: Locale, en: string, ru: string) => (locale === "ru" ? ru : en);
function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  content = "",
  className = "",
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  n.textContent = content;
  n.className = className;
  return n;
}
function action(label: string, handler: () => void): HTMLButtonElement {
  const b = node("button", label);
  b.type = "button";
  if (label === "Back" || label === "Назад") b.className = "panel-back";
  b.addEventListener("click", handler);
  return b;
}
function password(label: string, autocomplete: string): HTMLInputElement {
  const n = node("input");
  n.type = "password";
  n.setAttribute("autocomplete", autocomplete);
  n.setAttribute("aria-label", label);
  n.placeholder = label;
  return n;
}
function errorMessage(locale: Locale, code: string, uncertain = false): string {
  const t = (en: string, ru: string) => text(locale, en, ru);
  if (uncertain || code === "unknown" || code === "uncertain")
    return t(
      "The result is unknown. Do not repeat this operation; return to the account and check its state.",
      "Результат неизвестен. Не повторяйте операцию; вернитесь в аккаунт и проверьте состояние.",
    );
  switch (code) {
    case "offline":
      return t("No internet connection.", "Нет подключения к интернету.");
    case "unavailable":
      return t("Service unavailable.", "Сервис недоступен.");
    case "invalid_current_password":
      return t("Incorrect current master password.", "Неверный текущий мастер-пароль.");
    case "password_policy_failed":
      return t(
        "The new password does not meet the requirements.",
        "Новый пароль не соответствует требованиям.",
      );
    case "password_blocklisted":
      return t(
        "This password is too weak or commonly used.",
        "Этот пароль слишком простой или распространённый.",
      );
    case "passwords_do_not_match":
      return t("Passwords do not match.", "Пароли не совпадают.");
    case "admin_required":
      return t("Administrator access required.", "Нужны права администратора.");
    case "invalid_username":
      return t("Invalid username.", "Неверное имя пользователя.");
    case "not_found":
      return t("Connection not found. Refresh the list.", "Подключение не найдено. Обновите список.");
    case "changed":
      return t("The account changed. Refresh the list.", "Аккаунт изменился. Обновите список.");
    case "session_expired":
      return t("Your session expired.", "Срок сеанса истёк.");
    case "blocked":
      return t("This account is blocked.", "Этот аккаунт заблокирован.");
    default:
      return t("The operation failed.", "Операция не выполнена.");
  }
}
function dateLabel(value: string, locale: Locale): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleString(locale === "ru" ? "ru-RU" : "en-US", {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
}
function deviceName(label: string): string {
  if (!label.includes("Mozilla/")) return label;
  const browser = /Edg\//.test(label)
    ? "Edge"
    : /OPR\//.test(label)
      ? "Opera"
      : /Firefox\//.test(label)
        ? "Firefox"
        : /Chrome\//.test(label)
          ? "Chrome"
          : /Safari\//.test(label)
            ? "Safari"
            : "Browser";
  const os = /Windows/.test(label)
    ? "Windows"
    : /Android/.test(label)
      ? "Android"
      : /iPhone|iPad/.test(label)
        ? "iOS"
        : /Mac OS/.test(label)
          ? "macOS"
          : /Linux/.test(label)
            ? "Linux"
            : "";
  return os ? `${browser} · ${os}` : browser;
}

export function renderDevicesPanel(opts: AccessPanelOptions): AccessPanel {
  const t = (en: string, ru: string) => text(opts.locale, en, ru);
  const root = node("section", "", "card access-panel");
  let online = opts.online,
    disposed = false,
    busy = false,
    unknown = false,
    generation = 0;
  let selected: DeviceItem | null = null,
    devices: readonly DeviceItem[] = [];
  let secret: HTMLInputElement | null = null,
    message = "";
  const clearSecret = () => {
    if (secret) {
      secret.value = "";
      secret.type = "password";
      secret = null;
    }
  };
  function render(): void {
    if (disposed) return;
    clearSecret();
    const view = ++generation;
    const valid = () => !disposed && generation === view && !busy;
    root.dataset.view = selected ? "connection" : "devices";
    root.replaceChildren(node("h2", t("My devices", "Мои устройства")));
    if (!selected) root.append(node("p", t("Signed-in browsers for this account", "Здесь открыт ваш аккаунт"), "muted"));
    root.append(
      action(t("Back", "Назад"), () => {
        if (valid()) opts.onClose();
      }),
    );
    if (message) root.append(node("p", message, "access-message"));
    if (selected) {
      root.append(
        node("h3", deviceName(selected.deviceLabel)),
        node("p", `${t("Signed in", "Вход")}: ${dateLabel(selected.createdAt, opts.locale)}`),
      );
      root.append(
        action(t("Back to connections", "К подключениям"), () => {
          if (valid()) {
            selected = null;
            message = "";
            render();
          }
        }),
      );
      if (selected.isCurrentDevice) {
        root.append(
          node(
            "p",
            t(
              "To sign out of this browser, go to Profile → Account.",
              "Для выхода из этого браузера перейдите в Профиль → Аккаунт.",
            ),
          ),
        );
        root.append(
          action(t("Go to account", "Перейти в аккаунт"), () => {
            if (valid()) opts.onAccount();
          }),
        );
      } else {
        root.append(
          node(
            "p",
            t(
              "Disconnect this browser? Its local copy will be cleared only when it receives the notification.",
              "Отключить этот браузер? Его локальная копия очистится только после получения уведомления.",
            ),
          ),
        );
        secret = password(t("Current master password", "Текущий мастер-пароль"), "current-password");
        root.append(secret);
        const submit = action(t("Disconnect", "Отключить"), () => {
          if (valid()) void revoke(view);
        });
        submit.disabled = busy || !online || unknown;
        root.append(submit);
      }
    } else {
      if (!devices.length && !busy)
        root.append(node("p", t("No connections to show.", "Нет подключений для отображения.")));
      let others = false;
      for (const d of [...devices].sort((a, b) => Number(b.isCurrentDevice) - Number(a.isCurrentDevice))) {
        if (d.isCurrentDevice || !others) {
          root.append(node("h3", d.isCurrentDevice ? t("This device", "Это устройство") : t("Other devices", "Другие устройства")));
          others = !d.isCurrentDevice;
        }
        const row = node("div", "", "access-device");
        row.dataset.icon = d.isCurrentDevice ? "phone" : "device";
        row.append(
          node("strong", deviceName(d.deviceLabel)),
          node(
            "span",
            `${d.isCurrentDevice ? t("Current browser · ", "Текущий браузер · ") : ""}${t("Signed in", "Вход")}: ${dateLabel(d.createdAt, opts.locale)}`,
          ),
        );
        const details = action(t("Details", "Подробнее"), () => {
          if (valid()) {
            selected = d;
            message = "";
            render();
          }
        });
        details.setAttribute("aria-label", `${t("Details", "Подробнее")}: ${deviceName(d.deviceLabel)}, ${dateLabel(d.createdAt, opts.locale)}`);
        details.disabled = busy;
        row.append(details);
        root.append(row);
      }
      const refresh = action(t("Refresh", "Обновить"), () => {
        if (valid() && online && !unknown) void load();
      });
      refresh.disabled = busy || !online || unknown;
      root.append(refresh);
    }
  }
  async function load(): Promise<void> {
    if (disposed || busy || !online || unknown) return;
    busy = true;
    message = "";
    render();
    const token = generation;
    try {
      const result = await opts.call({ kind: "devices" });
      if (disposed || token !== generation) return;
      if (result.ok && result.kind === "devices") devices = result.devices;
      else
        message = errorMessage(
          opts.locale,
          result.ok ? "unavailable" : result.code,
          !result.ok && result.uncertain,
        );
    } catch {
      if (disposed || token !== generation) return;
      message = errorMessage(opts.locale, "unavailable");
    } finally {
      if (!disposed && token === generation) {
        busy = false;
        render();
      }
    }
  }
  async function revoke(view: number): Promise<void> {
    if (
      !selected ||
      selected.isCurrentDevice ||
      !secret ||
      !secret.value ||
      busy ||
      !online ||
      unknown ||
      view !== generation
    )
      return;
    const id = selected.deviceAuthId,
      pw = secret.value;
    busy = true;
    message = "";
    render();
    const token = generation;
    try {
      const result = await opts.call({ kind: "revoke", targetDeviceAuthId: id, password: pw });
      if (disposed || token !== generation) return;
      if (result.ok && result.kind === "revoke") {
        selected = null;
        busy = false;
        await load();
        return;
      }
      const code = result.ok ? "unknown" : result.code;
      unknown = code === "unknown" || code === "uncertain" || (!result.ok && !!result.uncertain);
      message = errorMessage(opts.locale, code, unknown);
    } catch {
      if (disposed || token !== generation) return;
      unknown = true;
      message = errorMessage(opts.locale, "unknown");
    } finally {
      if (!disposed && token === generation) {
        busy = false;
        render();
      }
    }
  }
  render();
  if (online) void load();
  else {
    message = errorMessage(opts.locale, "offline");
    render();
  }
  return {
    element: root,
    dispose() {
      disposed = true;
      generation++;
      clearSecret();
      root.replaceChildren();
    },
    mask() {
      if (secret) secret.type = "password";
    },
    setOnline(value) {
      online = value;
      if (!disposed && !busy) {
        if (!online) message = errorMessage(opts.locale, "offline");
        else if (!unknown) {
          void load();
          return;
        }
        render();
      }
    },
  };
}

export function renderPasswordPanel(opts: {
  locale: Locale;
  online: boolean;
  onClose(): void;
  onVault(): void;
  onChange: (
    currentPassword: string,
    newPassword: string,
    confirmPassword: string,
  ) => Promise<{ ok: boolean; code?: string; quickUnlockDisabled?: boolean }>;
}): AccessPanel {
  const t = (en: string, ru: string) => text(opts.locale, en, ru);
  const root = node("section", "", "card access-panel");
  let online = opts.online,
    disposed = false,
    busy = false,
    unknown = false,
    done = false,
    quick = false,
    generation = 0,
    message = "";
  let inputs: HTMLInputElement[] = [];
  function clear() {
    for (const i of inputs) {
      i.value = "";
      i.type = "password";
    }
    inputs = [];
  }
  function render() {
    if (disposed) return;
    clear();
    const view = ++generation;
    const valid = () => !disposed && view === generation && !busy;
    root.dataset.view = done ? "success" : "change";
    root.replaceChildren(node("h2", done ? t("Master password changed.", "Мастер-пароль изменён") : t("Change master password", "Смена мастер-пароля")));
    if (done) {
      root.append(node("p", t("Sign in again on your other devices with your new master password.", "На остальных устройствах войдите снова с новым мастер-паролем.")));
      if (quick)
        root.append(
          node(
            "p",
            t(
              "Quick unlock was disabled. Enable it again in Profile → Lock settings.",
              "Быстрая разблокировка отключена. Включить её снова можно в разделе «Профиль → Блокировка».",
            ),
          ),
        );
      root.append(
        action(t("Go to vault", "К хранилищу"), () => {
          if (valid()) opts.onVault();
        }),
      );
      return;
    }
    root.append(
      action(t("Back", "Назад"), () => {
        if (valid()) opts.onClose();
      }),
    );
    root.append(
      node(
        "p",
        t(
          "Other devices will need to sign in again. If enabled, quick unlock will be turned off.",
          "На других устройствах потребуется снова войти. Если включена быстрая разблокировка, она отключится.",
        ),
      ),
    );
    root.append(
      node(
        "p",
        t(
          "Use 15–128 characters, an uppercase letter, a digit and a special character. Common passwords are not accepted.",
          "От 15 до 128 символов, заглавная буква, цифра и специальный символ. Простые пароли не принимаются.",
        ),
      ),
    );
    const feedback = node("p", message, "access-message");
    feedback.hidden = !message;
    feedback.setAttribute("role", "status");
    root.append(feedback);
    if (!unknown) {
      inputs = [
        password(t("Current master password", "Текущий мастер-пароль"), "current-password"),
        password(t("New master password", "Новый мастер-пароль"), "new-password"),
        password(t("Confirm new password", "Повторите новый пароль"), "new-password"),
      ];
      inputs.forEach((input, index) => {
        const label = node("label", input.placeholder, "change-field");
        input.id = `change-password-${index}`;
        label.htmlFor = input.id;
        input.placeholder = "";
        const line = node("div", "", "auth-line");
        const toggle = action(t("Show", "Показать"), () => {
          if (!valid()) return;
          input.type = input.type === "password" ? "text" : "password";
          toggle.dataset.icon = input.type === "password" ? "eye" : "hide";
          toggle.textContent = input.type === "password" ? t("Show", "Показать") : t("Hide", "Скрыть");
        });
        toggle.className = "icon-only";
        toggle.dataset.icon = "eye";
        line.append(input, toggle);
        root.append(label, line);
      });
      const submit = action(t("Change password", "Сменить пароль"), () => {
        if (valid()) void change(view, feedback);
      });
      submit.className = "primary";
      submit.disabled = busy || !online;
      root.append(submit);
    }
  }
  async function change(view: number, feedback: HTMLElement) {
    if (view !== generation || busy || !online || unknown || inputs.length !== 3) return;
    const [current, next, confirm] = inputs.map((i) => i.value);
    const showError = () => {
      feedback.hidden = false;
      feedback.textContent = message;
    };
    if (next !== confirm) {
      message = errorMessage(opts.locale, "passwords_do_not_match");
      showError();
      return;
    }
    if (
      !current ||
      Array.from(next).length < 15 ||
      Array.from(next).length > 128 ||
      !/\p{Lu}/u.test(next) ||
      !/[0-9]/.test(next) ||
      !/[\p{P}\p{S}]/u.test(next)
    ) {
      message = errorMessage(opts.locale, "password_policy_failed");
      showError();
      return;
    }
    busy = true;
    render();
    const token = generation;
    try {
      const res = await opts.onChange(current, next, confirm);
      if (disposed || token !== generation) return;
      if (res.ok) {
        done = true;
        quick = !!res.quickUnlockDisabled;
        message = "";
      } else {
        unknown = !res.code || res.code === "unknown" || res.code === "uncertain";
        message = errorMessage(opts.locale, res.code ?? "unknown", unknown);
      }
    } catch {
      if (disposed || token !== generation) return;
      unknown = true;
      message = errorMessage(opts.locale, "unknown");
    } finally {
      if (!disposed && token === generation) {
        busy = false;
        render();
      }
    }
  }
  if (!online) message = errorMessage(opts.locale, "offline");
  render();
  return {
    element: root,
    dispose() {
      disposed = true;
      generation++;
      clear();
      root.replaceChildren();
    },
    mask() {
      for (const i of inputs) {
        i.type = "password";
        const button = i.nextElementSibling as HTMLButtonElement | null;
        if (button) { button.dataset.icon = "eye"; button.textContent = t("Show", "Показать"); }
      }
    },
    setOnline(value) {
      online = value;
      if (!disposed && !busy && !done) {
        if (!value) message = errorMessage(opts.locale, "offline");
        else if (!unknown) message = "";
        render();
      }
    },
  };
}
