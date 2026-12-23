export type AuthScreenState = {
  mode: "start" | "unlock" | "reauth" | "hidden";
  busy: boolean;
  online: boolean;
  allowTestBootstrap: boolean;
  deviceAuth: boolean;
  username?: string;
};

type Preview = { valid: boolean; admin?: boolean; expiresAt?: string; error?: string };
type Options = {
  preview: (value: string) => Promise<Preview>;

  i18n: { getLocale(): string };
  passInput: HTMLInputElement;
  authUserInput: HTMLInputElement;
  authInviteInput: HTMLInputElement;
  bootstrapBtn: HTMLButtonElement;
  unlockBtn: HTMLButtonElement;
  unlockDeviceAuthBtn: HTMLButtonElement;
  onlineSignInBtn: HTMLButtonElement;
  registerInviteBtn: HTMLButtonElement;
};

type Route = "choices" | "login" | "invite" | "register";
const strings = {
  en: {
    title: "Personal vault",
    intro: "For passwords, cards and notes. Everyone in the family has their own vault.",
    login: "Sign in",
    invite: "I have an invitation",
    back: "Back",
    username: "Username",
    password: "Master password",
    invitation: "Link or code",
    repeat: "Repeat master password",
    sharedTitle: "Is this someone else’s device?",
    shared:
      "An encrypted local copy is stored on this device. Sign out when finished to remove the local account from this device.",
    inviteTitle: "Create your account",
    inviteIntro: "Use the invitation provided to you.",
    policy: "Use 15–128 characters, including an uppercase letter, a digit, and a special character.",
    noReset: "Your master password cannot be reset. Keep it somewhere safe.",
    create: "Create account",
    unlockTitle: "Unlock your vault",
    unlock: "Unlock",
    device: "Unlock with device authentication",
    reauth: "Verify your account again",
    reauthIntro: "Sign in again to continue.",
    forgot: "Forgot your master password?",
    recovery:
      "The server cannot reset your master password, and an administrator cannot access your vault. If a supported device still has device unlock enabled, unlock there and complete fresh verification to export your data. A readable backup can be imported into a new account created with an invitation. Recovery is not guaranteed.",
    offline: "An internet connection is required for this action.",
    test: "Bootstrap Synthetic Account",
    mismatch: "Passwords must match and meet the requirements.",
  },
  ru: {
    title: "Личное хранилище",
    intro: "Для паролей, карт и заметок. У каждого в семье своё хранилище.",
    login: "Войти",
    invite: "У меня есть приглашение",
    back: "Назад",
    username: "Имя пользователя",
    password: "Мастер-пароль",
    invitation: "Ссылка или код",
    repeat: "Повторите мастер-пароль",
    sharedTitle: "Это чужое устройство?",
    shared:
      "На устройстве сохраняется зашифрованная локальная копия. По окончании выйдите из аккаунта, чтобы удалить локальный аккаунт с устройства.",
    inviteTitle: "Создайте аккаунт",
    inviteIntro: "Используйте полученное приглашение.",
    policy: "От 15 до 128 символов: заглавная буква, цифра и специальный символ.",
    noReset: "Мастер-пароль нельзя сбросить. Сохраните его в надёжном месте.",
    create: "Создать аккаунт",
    unlockTitle: "Хранилище заблокировано",
    unlock: "Разблокировать",
    device: "Разблокировать устройством",
    reauth: "Подтвердите аккаунт повторно",
    reauthIntro: "Войдите снова, чтобы продолжить.",
    forgot: "Забыли мастер-пароль?",
    recovery:
      "Сервер не может сбросить мастер-пароль, а администратор не имеет доступа к хранилищу. Если на поддерживаемом устройстве всё ещё включена разблокировка устройством, разблокируйте его и пройдите повторную проверку для экспорта данных. Читаемую резервную копию можно импортировать в новый аккаунт по приглашению. Восстановление не гарантировано.",
    offline: "Для этого действия нужно подключение к интернету.",
    test: "Создать тестовый аккаунт",
    mismatch: "Пароли должны совпадать и соответствовать требованиям.",
  },
} as const;

export function createAuthScreens(o: Options) {
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, css = "") => {
    const n = document.createElement(tag);
    n.className = css;
    return n;
  };
  const button = (css: string, icon?: string) => {
    const b = node("button", css);
    b.type = "button";
    if (icon) b.setAttribute("data-icon", icon);
    return b;
  };
  const element = node("section", "auth-screens"),
    title = node("h2"),
    intro = node("p", "auth-intro"),
    art = node("div", "key-art"),
    lock = node("div", "lock-art");
  art.setAttribute("aria-hidden", "true");
  lock.setAttribute("data-icon", "lock");
  lock.setAttribute("aria-hidden", "true");
  const back = button("auth-back", "back"),
    choices = node("div", "auth-choices");
  const choice = (primary: boolean) => {
    const control = button(primary ? "auth-primary" : "auth-secondary");
    const label = node("span", "choice-title"),
      caption = node("span", "choice-caption");
    control.append(label, caption);
    choices.append(control);
    return { control, label, caption };
  };
  const sign = choice(true),
    join = choice(false),
    help = node("p", "auth-help");
  const form = node("form", "auth-form"),
    fields = node("div", "auth-fields"),
    actions = node("div", "auth-actions");
  const repeat = node("input");
  repeat.autocomplete = "new-password";
  repeat.type = o.passInput.type = "password";
  o.authUserInput.autocomplete = "username";
  o.authInviteInput.autocomplete = "off";
  const reveals: { input: HTMLInputElement; toggle: HTMLButtonElement }[] = [];
  function field(input: HTMLInputElement, kind: string) {
    const box = node("div", "auth-field " + kind),
      label = node("label"),
      line = node("div", "auth-line");
    input.id = "access-" + kind;
    label.htmlFor = input.id;
    line.append(input);
    box.append(label, line);
    fields.append(box);
    if (input.type === "password") {
      const toggle = button("icon-only", "eye");
      reveals.push({ input, toggle });
      line.append(toggle);
      toggle.addEventListener("click", () => {
        input.type = input.type === "password" ? "text" : "password";
        paintEyes();
      });
    }
    return { box, label, line, input };
  }
  const invitation = field(o.authInviteInput, "invitation"),
    user = field(o.authUserInput, "username"),
    pass = field(o.passInput, "master");
  const userHint = node("p", "auth-hint"),
    policy = node("p", "auth-hint"),
    meter = node("div", "auth-meter");
  for (let j = 0; j < 5; j++) meter.append(node("span"));
  pass.box.append(meter, policy);
  user.box.append(userHint);
  const confirm = field(repeat, "repeat"),
    mismatch = node("p", "auth-error"),
    warning = node("p", "auth-warning");
  confirm.box.append(mismatch);
  warning.setAttribute("data-icon", "lock");
  const check = button("primary"),
    feedback = node("p", "auth-error"),
    offline = node("p", "auth-hint"),
    stamp = node("p", "auth-stamp");
  stamp.setAttribute("data-icon", "clock");
  feedback.setAttribute("role", "status");
  mismatch.setAttribute("role", "status");
  const shared = node("details", "auth-shared"),
    sharedTitle = node("summary"),
    sharedText = node("p");
  shared.append(sharedTitle, sharedText);
  const recovery = node("details", "auth-recovery"),
    recoveryTitle = node("summary"),
    recoveryText = node("p");
  recovery.append(recoveryTitle, recoveryText);
  const note = node("div", "auth-note"),
    noteTitle = node("strong"),
    noteText = node("p"),
    direct = button("text-action");
  note.append(noteTitle, noteText, direct);
  for (const c of [
    o.onlineSignInBtn,
    o.registerInviteBtn,
    o.unlockBtn,
    o.unlockDeviceAuthBtn,
    o.bootstrapBtn,
  ]) {
    c.type = "button";
    c.className = c === o.bootstrapBtn ? "text-action" : "primary";
  }
  o.unlockDeviceAuthBtn.setAttribute("data-icon", "device");
  actions.append(
    o.onlineSignInBtn,
    o.registerInviteBtn,
    o.unlockBtn,
    o.unlockDeviceAuthBtn,
    check,
    o.bootstrapBtn,
  );
  form.append(fields, feedback, offline, warning, actions, shared, recovery, note);
  element.append(back, art, lock, stamp, title, intro, choices, form, help);
  let state: AuthScreenState = {
    mode: "hidden",
    busy: false,
    online: false,
    allowTestBootstrap: false,
    deviceAuth: false,
  };
  let route: Route = "choices",
    preview: Preview | null = null,
    checking = false,
    sequence = 0;
  const tr = (en: string, ru: string) => (o.i18n.getLocale() === "ru" ? ru : en);
  function paintEyes() {
    for (const { input, toggle } of reveals) {
      const masked = input.type === "password";
      toggle.setAttribute("data-icon", masked ? "eye" : "hide");
      toggle.setAttribute(
        "aria-label",
        masked ? tr("Show password", "Показать пароль") : tr("Hide password", "Скрыть пароль"),
      );
      toggle.disabled = state.busy;
    }
  }
  function mask() {
    for (const { input } of reveals) input.type = "password";
    paintEyes();
  }
  function clearSecrets() {
    sequence++;
    checking = false;
    preview = null;
    mask();
    o.passInput.value = repeat.value = o.authInviteInput.value = "";
    recovery.open = shared.open = false;
  }
  function go(next: Route) {
    if (state.busy) return;
    clearSecrets();
    o.authUserInput.value = "";
    route = next;
    render();
    element.scrollIntoView?.({ block: "nearest" });
  }
  const criteria = () => {
    const p = o.passInput.value;
    return [
      Array.from(p).length >= 15,
      Array.from(p).length <= 128,
      /\p{Lu}/u.test(p),
      /[0-9]/.test(p),
      /[\p{P}\p{S}]/u.test(p),
    ];
  };
  const valid = () => criteria().every(Boolean) && o.passInput.value === repeat.value;
  const canRegister = () =>
    state.mode === "start" &&
    route === "register" &&
    preview?.valid === true &&
    !state.busy &&
    state.online &&
    !!o.authUserInput.value.trim() &&
    !!o.authInviteInput.value.trim() &&
    valid();
  async function verify() {
    if (state.mode !== "start" || route !== "invite" || checking || !state.online || state.busy) return;
    const value = o.authInviteInput.value.trim();
    if (!value) return;
    const seq = ++sequence;
    checking = true;
    preview = null;
    render();
    let result: Preview;
    try {
      result = await o.preview(value);
    } catch {
      result = { valid: false };
    }
    if (sequence !== seq || state.mode !== "start" || route !== "invite") return;
    checking = false;
    preview = result;
    if (result.valid) route = "register";
    render();
  }
  sign.control.addEventListener("click", () => go("login"));
  join.control.addEventListener("click", () => go("invite"));
  direct.addEventListener("click", () => go("login"));
  back.addEventListener("click", () => go("choices"));
  check.addEventListener("click", () => void verify());
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const b =
      state.mode === "unlock"
        ? o.unlockBtn
        : state.mode === "reauth" || route === "login"
          ? o.onlineSignInBtn
          : route === "invite"
            ? check
            : o.registerInviteBtn;
    if (!b.hidden && !b.disabled) b.click();
  });
  for (const input of [o.passInput, o.authUserInput, o.authInviteInput, repeat]) {
    input.addEventListener("input", () => {
      if (input === o.authInviteInput) {
        sequence++;
        preview = null;
        checking = false;
        if (route === "register") route = "invite";
      }
      render();
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
  }
  function render() {
    const t = strings[o.i18n.getLocale() === "ru" ? "ru" : "en"];
    const start = state.mode === "start",
      unlock = state.mode === "unlock",
      reauth = state.mode === "reauth";
    const choosing = start && route === "choices",
      login = start && route === "login",
      invite = start && route === "invite",
      register = start && route === "register",
      admin = register && preview?.admin;
    element.hidden = state.mode === "hidden";
    element.setAttribute("data-view", start ? route : state.mode);
    element.setAttribute("data-admin", String(!!admin));
    choices.hidden = help.hidden = art.hidden = !choosing;
    lock.hidden = !unlock;
    back.hidden = !start || choosing;
    back.disabled = state.busy;
    back.textContent = t.back;
    title.textContent = choosing
      ? t.title
      : unlock
        ? t.unlockTitle
        : reauth
          ? t.reauth
          : login
            ? tr("Sign in to your vault", "Вход в хранилище")
            : invite
              ? tr("Invitation", "Приглашение")
              : admin
                ? tr("Administrator account", "Аккаунт администратора")
                : t.inviteTitle;
    intro.textContent = choosing
      ? t.intro
      : login
        ? tr(
            "Use your account to sign in. You don’t need an invitation.",
            "Войдите в свой аккаунт. Приглашение для этого не нужно.",
          )
        : reauth
          ? t.reauthIntro
          : invite
            ? tr(
                "Copy the link or code from your message and paste it here.",
                "Скопируйте ссылку или код из сообщения и вставьте сюда.",
              )
            : register
              ? admin
                ? tr(
                    "You can invite your family, but you cannot read their entries.",
                    "Вы сможете приглашать близких, но не сможете читать их записи.",
                  )
                : tr(
                    "You get your own vault. Even the administrator cannot see your entries.",
                    "У вас будет своё хранилище. Даже администратор не увидит ваши записи.",
                  )
              : "";
    stamp.hidden = !register;
    const expiry = preview?.expiresAt && new Date(preview.expiresAt);
    stamp.textContent =
      expiry && Number.isFinite(+expiry)
        ? tr("Invitation valid until ", "Приглашение до ") +
          expiry.toLocaleString(o.i18n.getLocale(), {
            day: "numeric",
            month: "long",
            hour: "2-digit",
            minute: "2-digit",
          })
        : tr("Invitation verified", "Приглашение действительно");
    sign.label.textContent = t.login;
    join.label.textContent = t.invite;
    sign.caption.textContent = tr("I already have an account", "У меня уже есть аккаунт");
    join.caption.textContent = tr("I want to create an account", "Хочу создать аккаунт");
    sign.control.disabled = join.control.disabled = state.busy;
    help.textContent = tr(
      "No invitation? Ask your family administrator for one.",
      "Нет приглашения? Попросите его у администратора семьи.",
    );
    form.hidden = choosing && !state.allowTestBootstrap;
    form.setAttribute("aria-label", title.textContent);
    fields.hidden = choosing;
    user.label.textContent = t.username;
    pass.label.textContent = t.password;
    confirm.label.textContent = t.repeat;
    invitation.label.textContent = t.invitation;
    user.box.hidden = o.authUserInput.hidden = !(login || register || reauth);
    invitation.box.hidden = o.authInviteInput.hidden = !invite;
    pass.box.hidden = o.passInput.hidden = !(login || register || unlock || reauth);
    confirm.box.hidden =
      repeat.hidden =
      warning.hidden =
      meter.hidden =
      policy.hidden =
      userHint.hidden =
        !register;
    o.authUserInput.readOnly = reauth && !!state.username;
    if (reauth && state.username) o.authUserInput.value = state.username;
    o.passInput.autocomplete = register ? "new-password" : "current-password";
    o.passInput.placeholder = unlock ? tr("Enter your master password", "Введите мастер-пароль") : "";
    userHint.textContent = tr(
      "3–64 characters, no spaces. Case insensitive.",
      "3–64 символа без пробелов. Регистр не важен.",
    );
    const score = o.passInput.value ? criteria().filter(Boolean).length : 0;
    meter.setAttribute("data-score", String(score));
    policy.textContent =
      score === 5 ? tr("Password meets the requirements.", "Пароль соответствует требованиям.") : t.policy;
    warning.textContent = t.noReset;
    mismatch.hidden = !register || !repeat.value || valid();
    mismatch.textContent = t.mismatch;
    feedback.hidden = !invite || !preview || preview.valid;
    feedback.textContent =
      preview?.error ||
      tr(
        "Could not verify the invitation. Please try again.",
        "Не удалось проверить приглашение. Повторите попытку.",
      );
    offline.hidden = state.online || !(login || invite || register || reauth);
    offline.textContent = t.offline;
    o.onlineSignInBtn.textContent = state.busy ? tr("Signing in…", "Проверяем данные…") : t.login;
    o.registerInviteBtn.textContent = admin
      ? tr("Create administrator account", "Создать аккаунт администратора")
      : t.create;
    o.unlockBtn.textContent = t.unlock;
    o.unlockDeviceAuthBtn.textContent = t.device;
    o.bootstrapBtn.textContent = t.test;
    shared.hidden = !(login || reauth);
    sharedTitle.textContent = t.sharedTitle;
    sharedText.textContent = t.shared;
    recovery.hidden = !(login || unlock || reauth);
    recoveryTitle.textContent = t.forgot;
    recoveryText.textContent = t.recovery;
    note.hidden = !login && !invite;
    noteTitle.textContent = login
      ? tr("On this device", "На этом устройстве")
      : tr("Already have an account?", "Уже есть аккаунт?");
    noteText.textContent = login
      ? tr(
          "You need internet for the first sign-in. An encrypted copy stays in this browser for offline use.",
          "Для первого входа нужен интернет. Зашифрованная копия останется в этом браузере для работы без сети.",
        )
      : "";
    direct.hidden = !invite;
    direct.textContent = tr("Sign in without an invitation", "Войти без приглашения");
    check.textContent = checking
      ? tr("Checking…", "Проверяем…")
      : tr("Check invitation", "Проверить приглашение");
    check.hidden = !invite;
    check.disabled = checking || !state.online || !o.authInviteInput.value.trim();
    o.onlineSignInBtn.hidden = !(login || reauth);
    o.registerInviteBtn.hidden = !register;
    o.unlockBtn.hidden = !unlock;
    o.unlockDeviceAuthBtn.hidden = !(unlock && state.deviceAuth);
    o.bootstrapBtn.hidden = !choosing || !state.allowTestBootstrap;
    o.onlineSignInBtn.disabled =
      state.busy || !state.online || !o.authUserInput.value.trim() || !o.passInput.value;
    o.registerInviteBtn.disabled = !canRegister();
    o.unlockBtn.disabled = state.busy || !o.passInput.value;
    o.unlockDeviceAuthBtn.disabled = state.busy;
    o.bootstrapBtn.disabled = state.busy || !state.online;
    for (const i of [o.authUserInput, o.authInviteInput, o.passInput, repeat])
      i.disabled = state.busy || checking;
    paintEyes();
  }
  return {
    element,
    canRegister,
    clearSecrets,
    mask,
    async openInvitation(value: string) {
      if (state.mode !== "start" || state.busy || !value) return;
      go("invite");
      o.authInviteInput.value = value;
      render();
      await verify();
    },
    update(next: AuthScreenState) {
      if (next.mode !== state.mode) {
        clearSecrets();
        o.authUserInput.value = "";
        route = "choices";
      }
      state = next;
      render();
    },
  };
}
