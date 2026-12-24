import type {
  AccessPanel,
  AccessPanelOptions,
  AccessRequest,
  AccessResult,
  InviteItem,
  MemberItem,
} from "../access.ts";

/** Administrator-only metadata view. Authorization remains the server's responsibility. */
export function renderFamilyPanel(opts: AccessPanelOptions): AccessPanel {
  const ru = opts.locale === "ru";
  const t = (en: string, rus: string) => (ru ? rus : en);
  const root = document.createElement("section");
  root.className = "family-panel";
  let online = opts.online,
    disposed = false,
    closed = false,
    busy = false,
    epoch = 0;
  let members: readonly MemberItem[] = [],
    invites: readonly InviteItem[] = [],
    serverNow = Date.now(),
    serverAt = Date.now();
  let requireInviteCheck = false;
  let notice = "",
    dialog: "invite" | "link" | "toggle" | "delete" | "cancel" | null = opts.startInvite ? "invite" : null;
  let member: MemberItem | null = null,
    invite: InviteItem | null = null,
    link = "";
  let secretInput: HTMLInputElement | null = null;
  const el = (tag: string, text = "", cls = "") => {
    const n = document.createElement(tag);
    n.textContent = text;
    if (cls) n.className = cls;
    return n;
  };
  const addButton = (parent: HTMLElement, text: string, action: () => void, cls = "", disabled = false) => {
    const b = el("button", text, cls) as HTMLButtonElement;
    b.type = "button";
    b.disabled = disabled;
    b.addEventListener("click", action);
    parent.append(b);
    return b;
  };
  const erase = () => {
    if (secretInput) secretInput.value = "";
    secretInput = null;
    link = "";
  };
  const closeDialog = () => {
    erase();
    dialog = null;
    member = null;
    invite = null;
  };
  const errorMessage = (r: { code: string; uncertain?: boolean }) => {
    if (r.uncertain || r.code === "uncertain")
      return t(
        "The result is unknown. Check the list before trying again.",
        "Результат неизвестен. Проверьте список, прежде чем повторить действие.",
      );
    const messages: Record<string, [string, string]> = {
      offline: ["You are offline.", "Нет подключения к сети."],
      unavailable: ["Service unavailable. Try again later.", "Сервис недоступен. Попробуйте позже."],
      admin_required: ["Administrator access is required.", "Нужны права администратора."],
      invalid_current_password: ["Incorrect master password.", "Неверный мастер-пароль."],
      invalid_username: ["The name does not match.", "Имя не совпадает."],
      not_found: [
        "This item no longer exists. Refresh the list.",
        "Объект больше не существует. Обновите список.",
      ],
      changed: ["The information has changed. Refresh the list.", "Данные изменились. Обновите список."],
      session_expired: [
        "Your session has expired. Unlock again.",
        "Сеанс истёк. Разблокируйте приложение снова.",
      ],
      blocked: ["This action is blocked.", "Действие заблокировано."],
      unknown: ["Something went wrong.", "Не удалось выполнить действие."],
    };
    const pair = messages[r.code] ?? messages.unknown;
    return t(pair[0], pair[1]);
  };
  const call = async (request: AccessRequest): Promise<AccessResult> => {
    try {
      return await opts.call(request);
    } catch {
      return { ok: false, code: "uncertain", uncertain: true };
    }
  };
  const load = async () => {
    if (!online || disposed || busy) {
      if (!online) {
        notice = errorMessage({ code: "offline" });
        render();
      }
      return;
    }
    busy = true;
    const version = epoch;
    render();
    // The worker serializes account operations. Complete each read before starting the next one.
    const results = [await call({ kind: "members" })];
    if (!closed && !disposed && epoch === version && online) results.push(await call({ kind: "invites" }));
    busy = false;
    if (disposed || closed) return;
    if (version !== epoch) {
      render();
      return;
    }
    for (const r of results) {
      if (!r.ok) notice = errorMessage(r);
      else if (r.kind === "members") members = r.members;
      else if (r.kind === "invites") {
        requireInviteCheck = false;
        invites = r.invites;
        const n = Date.parse(r.serverNow);
        serverNow = Number.isFinite(n) ? n : Date.now();
        serverAt = Date.now();
      }
    }
    render();
  };
  const mutate = async (request: AccessRequest) => {
    if (busy || !online || disposed) return;
    busy = true;
    notice = "";
    const version = epoch;
    render();
    const result = await call(request);
    busy = false;
    if (disposed || closed) return;
    if (version !== epoch) {
      render();
      return;
    }
    if (!result.ok) {
      notice = errorMessage(result);
      if (result.uncertain || result.code === "uncertain") {
        if (request.kind === "issueInvite") requireInviteCheck = true;
        closeDialog();
      }
      render();
      return;
    }
    if (request.kind === "issueInvite" && result.kind === "issueInvite") {
      link = `${location.origin}${location.pathname}#invite=${encodeURIComponent(result.token)}`;
      dialog = "link";
      render();
      return;
    }
    closeDialog();
    const doneText = t("Done.", "Готово.");
    if (opts.onToast) {
      notice = "";
      opts.onToast(doneText);
    } else {
      notice = doneText;
    }
    await load();
  };
  const state = (i: InviteItem) =>
    i.redeemedAt
      ? "used"
      : i.cancelledAt
        ? "cancelled"
        : Date.parse(i.expiresAt) < serverNow + (Date.now() - serverAt)
          ? "expired"
          : "active";
  const when = (s: string) => {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? s : d.toLocaleString(ru ? "ru-RU" : "en-US");
  };
  function render() {
    if (disposed || closed) return;
    if (secretInput) {
      secretInput.value = "";
      secretInput = null;
    }
    root.replaceChildren();
    const header = el("header", "", "family-header");
    header.append(el("h1", t("Family", "Семья")));
    if (!dialog) header.append(el("p", t("Everyone has a private vault.", "У каждого своё личное хранилище."), "muted"));
    addButton(
      header,
      t("Close", "Закрыть"),
      () => {
        if (disposed || closed) return;
        closed = true;
        epoch++;
        closeDialog();
        root.replaceChildren();
        opts.onClose();
      },
      "family-close",
    );
    root.append(header);
    if (notice) {
      const msg = el("p", notice, "family-notice");
      msg.setAttribute("role", "status");
      root.append(msg);
    }
    const section = el("section", "", "family-section");
    section.append(el("h2", t("Members", "Участники")));
    for (const m of members) {
      const card = el("article", "", "family-member");
      card.append(el("h3", m.username));
      card.dataset.icon = "person";
      card.append(
        el(
          "p",
          `${m.isAdmin ? t("Administrator", "Администратор") : t("Member", "Участник")} · ${m.enabled ? t("Active", "Доступен") : t("Suspended", "Доступ приостановлен")}`,
        ),
      );
      if (m.accountId !== opts.accountId && !m.isAdmin) {
        addButton(
          card,
          m.enabled ? t("Suspend", "Приостановить") : t("Restore access", "Вернуть доступ"),
          () => {
            member = m;
            dialog = "toggle";
            notice = "";
            render();
          },
          "family-toggle",
          busy || !online,
        );
        addButton(
          card,
          t("Remove", "Удалить"),
          () => {
            member = m;
            dialog = "delete";
            notice = "";
            render();
          },
          "family-remove",
          busy || !online,
        );
      }
      section.append(card);
    }
    root.append(section);
    const list = el("section", "", "family-section family-invites");
    list.append(el("h2", t("My invitations", "Мои приглашения")));
    addButton(
      list,
      t("Create invitation", "Пригласить участника"),
      () => {
        dialog = "invite";
        notice = "";
        render();
      },
      "family-create",
      busy || !online || requireInviteCheck,
    );
    addButton(
      list,
      t("Refresh list", "Обновить список"),
      () => {
        notice = "";
        void load();
      },
      "family-refresh",
      busy || !online,
    );
    const sorted = [...invites].sort(
      (a, b) =>
        Number(state(b) === "active") - Number(state(a) === "active") ||
        Date.parse(b.createdAt) - Date.parse(a.createdAt),
    );
    for (const i of sorted) {
      const s = state(i);
      const labels = {
        active: t("Active", "Действует"),
        used: t("Used", "Использовано"),
        cancelled: t("Cancelled", "Отменено"),
        expired: t("Expired", "Истекло"),
      };
      const card = el("article", "", "family-invite");
      card.append(el("p", `${labels[s]} · ${t("Created", "Создано")}: ${when(i.createdAt)}`));
      if (s === "active")
        addButton(
          card,
          t("Cancel invitation", "Отменить приглашение"),
          () => {
            invite = i;
            dialog = "cancel";
            notice = "";
            render();
          },
          "family-cancel-invite",
          busy || !online,
        );
      list.append(card);
    }
    root.append(list);
    if (!dialog) {
      root.append(el("p", t("You manage access but cannot read other members’ entries.", "Вы управляете доступом, но не видите записи других участников."), "family-note"));
      return;
    }
    const box = el("section", "", "family-dialog");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", t("Confirmation", "Подтверждение"));
    if (dialog === "invite") {
      box.append(
        el("h2", t("Create invitation", "Создать приглашение")),
        el(
          "p",
          t(
            "The link is valid for 24 hours and grants ordinary member access. It is not sent automatically.",
            "Ссылка действует 24 часа и даёт права обычного участника. Она не отправляется автоматически.",
          ),
        ),
      );
      addButton(
        box,
        t("Create link", "Создать ссылку"),
        () => void mutate({ kind: "issueInvite" }),
        "family-issue",
        busy || !online || requireInviteCheck,
      );
    } else if (dialog === "link") {
      box.append(
        el("h2", t("Invitation link", "Ссылка-приглашение")),
        el(
          "p",
          t(
            "Save or share it now. It will not be shown again.",
            "Скопируйте или передайте её сейчас. Позже она не появится.",
          ),
        ),
      );
      const field = el("input", "", "family-link") as HTMLInputElement;
      field.type = "text";
      field.value = link;
      field.readOnly = true;
      field.setAttribute("aria-label", t("Invitation link", "Ссылка-приглашение"));
      box.append(field);
      secretInput = field;
      addButton(
        box,
        t("Copy link", "Копировать ссылку"),
        () => {
          if (busy || !link) return;
          busy = true;
          const version = epoch,
            value = link;
          void (async () => {
            try {
              await navigator.clipboard.writeText(value);
              if (!disposed && !closed && epoch === version && dialog === "link") {
                notice = "";
                opts.onLinkCopied?.();
              }
            } catch {
              if (!disposed && epoch === version)
                notice = t(
                  "Could not copy. Select the link and copy it manually.",
                  "Не удалось скопировать. Выделите ссылку и скопируйте вручную.",
                );
            } finally {
              busy = false;
              if (!disposed && !closed) render();
            }
          })();
        },
        "family-copy",
        busy,
      );
      if (typeof navigator.share === "function")
        addButton(
          box,
          t("Share", "Поделиться"),
          () => {
            if (busy || !link) return;
            busy = true;
            const version = epoch;
            void navigator
              .share({ url: link })
              .catch(() => {
                if (!disposed && version === epoch)
                  notice = t("Sharing was not completed.", "Передача не завершена.");
              })
              .finally(() => {
                busy = false;
                if (!disposed && !closed) render();
              });
          },
          "family-share",
          busy,
        );
    } else if (dialog === "toggle" && member) {
      const m = member;
      box.append(
        el(
          "h2",
          m.enabled ? t("Suspend access?", "Приостановить доступ?") : t("Restore access?", "Вернуть доступ?"),
        ),
        el("p", m.username),
      );
      box.append(
        el(
          "p",
          m.enabled
            ? t(
                "The vault will lock when the device receives the notice. Entries and drafts will be kept.",
                "Хранилище заблокируется, когда устройство получит уведомление. Записи и черновики сохранятся.",
              )
            : t("The member can sign in again.", "Участник сможет снова войти."),
        ),
      );
      addButton(
        box,
        t("Confirm", "Подтвердить"),
        () => void mutate({ kind: "setEnabled", targetAccountId: m.accountId, enabled: !m.enabled }),
        "family-confirm-toggle",
        busy || !online,
      );
    } else if (dialog === "cancel" && invite) {
      const i = invite;
      box.append(
        el("h2", t("Cancel invitation?", "Отменить приглашение?")),
        el("p", `${t("Created", "Создано")}: ${when(i.createdAt)}`),
      );
      addButton(
        box,
        t("Confirm cancellation", "Подтвердить отмену"),
        () => void mutate({ kind: "cancelInvite", inviteId: i.inviteId }),
        "family-confirm-cancel",
        busy || !online,
      );
    } else if (dialog === "delete" && member) {
      const m = member;
      box.append(
        el("h2", t("Remove member permanently?", "Удалить участника навсегда?")),
        el("strong", m.username),
        el(
          "p",
          t(
            "The account and its vault will be permanently deleted. Local copies are cleared when devices receive the notice. Separate backups remain. Enter the member name and your own master password.",
            "Аккаунт и его хранилище будут удалены безвозвратно. Устройства очистят локальные копии, когда получат уведомление. Отдельные резервные файлы останутся. Введите имя участника и свой мастер-пароль.",
          ),
        ),
      );
      const nameLabel = el("label", t("Member name", "Имя участника"));
      const name = el("input") as HTMLInputElement;
      name.type = "text";
      name.autocomplete = "off";
      nameLabel.append(name);
      box.append(nameLabel);
      const passLabel = el("label", t("Your master password", "Ваш мастер-пароль"));
      const password = el("input") as HTMLInputElement;
      password.type = "password";
      password.autocomplete = "current-password";
      passLabel.append(password);
      box.append(passLabel);
      secretInput = password;
      addButton(
        box,
        t("Remove permanently", "Удалить безвозвратно"),
        () => {
          if (name.value !== m.username) {
            notice = t("The name does not match.", "Имя не совпадает.");
            password.value = "";
            render();
            return;
          }
          if (!password.value) {
            notice = t("Enter your master password.", "Введите мастер-пароль.");
            render();
            return;
          }
          const p = password.value;
          password.value = "";
          void mutate({
            kind: "deleteMember",
            targetAccountId: m.accountId,
            targetUsername: name.value,
            password: p,
          });
        },
        "family-confirm-delete",
        busy || !online,
      );
    }
    section.hidden = list.hidden = true;
    addButton(
      box,
      dialog === "link" ? t("Done", "Готово") : t("Back", "Назад"),
      () => {
        if (busy) return;
        const issued = dialog === "link";
        closeDialog();
        notice = "";
        if (issued && online) void load();
        else render();
      },
      "family-dialog-close",
      busy,
    );
    section.hidden = list.hidden = true;
    header.hidden = true;
    root.append(box);
    if (root.isConnected) window.scrollTo(0, 0);
  }
  render();
  void load();
  return {
    element: root,
    dispose() {
      if (disposed) return;
      disposed = true;
      epoch++;
      closeDialog();
      root.replaceChildren();
    },
    mask() {
      if (disposed) return;
      epoch++;
      closeDialog();
      notice = "";
      render();
    },
    setOnline(value) {
      if (disposed) return;
      online = value;
      if (!value) notice = errorMessage({ code: "offline" });
      else {
        notice = "";
      }
      render();
    },
  };
}
