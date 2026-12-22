export type AuthScreenState = {
  mode: 'start' | 'unlock' | 'reauth' | 'hidden';
  busy: boolean;
  online: boolean;
  allowTestBootstrap: boolean;
  deviceAuth: boolean;
  username?: string;
};

type Options = {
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

type Route = 'choices' | 'login' | 'invite';
const strings = {
  en: {
    title: 'Your passwords, protected', intro: 'Choose how to continue.', login: 'Sign in', invite: 'I have an invitation', back: 'Back',
    username: 'Username', password: 'Master password', invitation: 'Invitation code', repeat: 'Repeat new master password',
    sharedTitle: 'Is this someone else’s device?', shared: 'An encrypted local copy is stored on this device. Sign out when finished to remove the local account from this device.',
    inviteTitle: 'Create your account', inviteIntro: 'Use the invitation provided to you.', policy: 'Use 15–128 characters, including an uppercase letter, a digit, and a special character.', noReset: 'Your master password cannot be reset. Keep it somewhere safe.', create: 'Create account',
    unlockTitle: 'Unlock your vault', unlock: 'Unlock', device: 'Unlock with device authentication', reauth: 'Verify your account again', reauthIntro: 'Sign in again to continue.',
    forgot: 'Forgot your master password?', recovery: 'The server cannot reset your master password, and an administrator cannot access your vault. If a supported device still has device unlock enabled, unlock there and complete fresh verification to export your data. A readable backup can be imported into a new account created with an invitation. Recovery is not guaranteed.',
    offline: 'An internet connection is required for this action.', test: 'Bootstrap Synthetic Account', mismatch: 'Passwords must match and meet the requirements.'
  },
  ru: {
    title: 'Ваши пароли под защитой', intro: 'Выберите, как продолжить.', login: 'Войти', invite: 'У меня есть приглашение', back: 'Назад',
    username: 'Имя пользователя', password: 'Мастер-пароль', invitation: 'Код приглашения', repeat: 'Повторите новый мастер-пароль',
    sharedTitle: 'Это чужое устройство?', shared: 'На устройстве сохраняется зашифрованная локальная копия. По окончании выйдите из аккаунта, чтобы удалить локальный аккаунт с устройства.',
    inviteTitle: 'Создание аккаунта', inviteIntro: 'Используйте полученное приглашение.', policy: 'От 15 до 128 символов: заглавная буква, цифра и специальный символ.', noReset: 'Мастер-пароль нельзя сбросить. Сохраните его в надёжном месте.', create: 'Создать аккаунт',
    unlockTitle: 'Разблокируйте хранилище', unlock: 'Разблокировать', device: 'Разблокировать устройством', reauth: 'Подтвердите аккаунт повторно', reauthIntro: 'Войдите снова, чтобы продолжить.',
    forgot: 'Забыли мастер-пароль?', recovery: 'Сервер не может сбросить мастер-пароль, а администратор не имеет доступа к хранилищу. Если на поддерживаемом устройстве всё ещё включена разблокировка устройством, разблокируйте его и пройдите повторную проверку для экспорта данных. Читаемую резервную копию можно импортировать в новый аккаунт по приглашению. Восстановление не гарантировано.',
    offline: 'Для этого действия нужно подключение к интернету.', test: 'Создать тестовый аккаунт', mismatch: 'Пароли должны совпадать и соответствовать требованиям.'
  }
} as const;

export function createAuthScreens(o: Options): { element: HTMLElement; update(state: AuthScreenState): void; canRegister(): boolean; clearSecrets(): void; openInvitation(token: string): void } {
  const node = <K extends keyof HTMLElementTagNameMap>(tag: K, className = ''): HTMLElementTagNameMap[K] => {
    const e = document.createElement(tag); e.className = className; return e;
  };
  const element = node('section', 'auth-screens');
  const title = node('h2'); const intro = node('p', 'auth-intro');
  const form = node('form', 'auth-form');
  const choices = node('div', 'auth-choices');
  const loginChoice = node('button', 'auth-primary'); const inviteChoice = node('button');
  const back = node('button', 'auth-back');
  const fields = node('div', 'auth-fields');
  const userLabel = node('label'); const userText = node('span'); userLabel.append(userText, o.authUserInput);
  const inviteLabel = node('label'); const inviteText = node('span'); inviteLabel.append(inviteText, o.authInviteInput);
  const passLabel = node('label'); const passText = node('span'); passLabel.append(passText, o.passInput);
  const repeatLabel = node('label'); const repeatText = node('span'); const repeatInput = node('input'); repeatInput.type = 'password'; repeatInput.autocomplete = 'new-password'; repeatLabel.append(repeatText, repeatInput);
  const policy = node('p', 'auth-hint'); const noReset = node('p', 'auth-hint'); const mismatch = node('p', 'auth-error'); mismatch.setAttribute('role', 'status');
  const shared = node('aside', 'auth-shared'); const sharedTitle = node('strong'); const sharedText = node('p'); shared.append(sharedTitle, sharedText);
  const offline = node('p', 'auth-hint'); offline.setAttribute('role', 'status');
  const actions = node('div', 'auth-actions');
  const recovery = node('details', 'auth-recovery'); const recoveryTitle = node('summary'); const recoveryText = node('p'); recovery.append(recoveryTitle, recoveryText);
  choices.append(loginChoice, inviteChoice);
  fields.append(userLabel, inviteLabel, passLabel, repeatLabel, policy, noReset, mismatch);
  actions.append(o.onlineSignInBtn, o.registerInviteBtn, o.unlockBtn, o.unlockDeviceAuthBtn, o.bootstrapBtn);
  form.append(fields, offline, actions, shared, recovery);
  element.append(back, title, intro, choices, form);
  for (const button of [loginChoice, inviteChoice, back, o.onlineSignInBtn, o.registerInviteBtn, o.unlockBtn, o.unlockDeviceAuthBtn, o.bootstrapBtn]) button.type = 'button';
  o.passInput.type = 'password'; o.authUserInput.autocomplete = 'username'; o.authInviteInput.autocomplete = 'off';
  let route: Route = 'choices';
  let state: AuthScreenState = { mode: 'hidden', busy: false, online: false, allowTestBootstrap: false, deviceAuth: false };
  const clearSecrets = () => { o.passInput.value = ''; o.authInviteInput.value = ''; repeatInput.value = ''; };
  const validPassword = () => Array.from(o.passInput.value).length >= 15 && Array.from(o.passInput.value).length <= 128 && /\p{Lu}/u.test(o.passInput.value) && /[0-9]/.test(o.passInput.value) && /[\p{P}\p{S}]/u.test(o.passInput.value) && o.passInput.value === repeatInput.value;
  const canRegister = () => state.mode === 'start' && route === 'invite' && !state.busy && state.online && !!o.authUserInput.value.trim() && !!o.authInviteInput.value.trim() && validPassword();
  const changeRoute = (next: Route) => { if (state.busy) return; clearSecrets(); o.authUserInput.value = ''; route = next; render(); };
  loginChoice.addEventListener('click', () => changeRoute('login'));
  inviteChoice.addEventListener('click', () => changeRoute('invite'));
  back.addEventListener('click', () => changeRoute('choices'));
  form.addEventListener('submit', event => {
    event.preventDefault();
    const target = state.mode === 'unlock' ? o.unlockBtn : state.mode === 'reauth' || route === 'login' ? o.onlineSignInBtn : route === 'invite' ? o.registerInviteBtn : o.bootstrapBtn;
    if (!target.hidden && !target.disabled) target.click();
  });
  for (const input of [o.passInput, o.authUserInput, o.authInviteInput, repeatInput]) input.addEventListener('input', () => render());
  for (const input of [o.passInput, o.authUserInput, o.authInviteInput, repeatInput]) input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); form.requestSubmit(); }
  });
  function render(): void {
    const t = strings[o.i18n.getLocale() === 'ru' ? 'ru' : 'en'];
    const start = state.mode === 'start', unlock = state.mode === 'unlock', reauth = state.mode === 'reauth';
    const choosing = start && route === 'choices', login = start && route === 'login', invite = start && route === 'invite';
    element.hidden = state.mode === 'hidden'; choices.hidden = !choosing; back.hidden = !(login || invite); back.disabled = state.busy;
    title.textContent = unlock ? t.unlockTitle : reauth ? t.reauth : invite ? t.inviteTitle : t.title;
    form.setAttribute('aria-label', unlock ? t.unlockTitle : reauth ? t.reauth : invite ? t.inviteTitle : t.login);
    intro.textContent = choosing ? t.intro : invite ? t.inviteIntro : reauth ? t.reauthIntro : '';
    loginChoice.textContent = t.login; inviteChoice.textContent = t.invite; back.textContent = t.back;
    loginChoice.disabled = inviteChoice.disabled = state.busy;
    userText.textContent = t.username; passText.textContent = t.password; inviteText.textContent = t.invitation; repeatText.textContent = t.repeat;
    o.authUserInput.placeholder = t.username; o.passInput.placeholder = t.password; o.authInviteInput.placeholder = t.invitation;
    o.passInput.autocomplete = invite ? 'new-password' : 'current-password';
    policy.textContent = t.policy; noReset.textContent = t.noReset; mismatch.textContent = t.mismatch;
    sharedTitle.textContent = t.sharedTitle; sharedText.textContent = t.shared;
    recoveryTitle.textContent = t.forgot; recoveryText.textContent = t.recovery;
    offline.textContent = t.offline;
    o.onlineSignInBtn.textContent = t.login; o.registerInviteBtn.textContent = t.create; o.unlockBtn.textContent = t.unlock; o.unlockDeviceAuthBtn.textContent = t.device; o.bootstrapBtn.textContent = t.test;
    const testMode = choosing && state.allowTestBootstrap;
    fields.hidden = !(login || invite || unlock || reauth);
    userLabel.hidden = !(login || invite || reauth); o.authUserInput.hidden = userLabel.hidden;
    o.authUserInput.readOnly = reauth && !!state.username;
    if (reauth && state.username) o.authUserInput.value = state.username;
    inviteLabel.hidden = !invite; o.authInviteInput.hidden = !invite;
    passLabel.hidden = !(login || invite || unlock || reauth); o.passInput.hidden = passLabel.hidden;
    repeatLabel.hidden = policy.hidden = noReset.hidden = !invite;
    mismatch.hidden = !invite || !repeatInput.value || validPassword();
    shared.hidden = !(login || reauth); recovery.hidden = !(login || unlock || reauth);
    offline.hidden = state.online || !(login || invite || reauth);
    o.onlineSignInBtn.hidden = !(login || reauth); o.registerInviteBtn.hidden = !invite; o.unlockBtn.hidden = !unlock; o.unlockDeviceAuthBtn.hidden = !(unlock && state.deviceAuth); o.bootstrapBtn.hidden = !testMode;
    o.onlineSignInBtn.disabled = state.busy || !state.online || !o.authUserInput.value.trim() || !o.passInput.value;
    o.registerInviteBtn.disabled = !canRegister(); o.unlockBtn.disabled = state.busy || !o.passInput.value; o.unlockDeviceAuthBtn.disabled = state.busy; o.bootstrapBtn.disabled = state.busy || !state.online;
    for (const input of [o.passInput, o.authUserInput, o.authInviteInput, repeatInput]) input.disabled = state.busy;
  }
  return {
    element, canRegister,
    openInvitation(token) {
      if (state.mode !== 'start' || state.busy || !token) return;
      changeRoute('invite');
      o.authInviteInput.value = token;
      render();
    },
    clearSecrets() { clearSecrets(); render(); },
    update(next) {
      if (next.mode !== state.mode) {
        clearSecrets();
        o.authUserInput.value = '';
        route = 'choices';
        recovery.open = false;
      }
      state = next;
      render();
    },
  };
}
