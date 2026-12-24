import { normalizeTagName, TAG_NAME_MAX } from "../tagName.ts";
import type { TagSummary } from "../worker/vaultRuntime.ts";
import { el } from "./entryForms.ts";
import type { EntryLocaleSource } from "./entryLabels.ts";

export type TagReply = { readonly ok: boolean; readonly tagId?: string; readonly code?: string };

/** What the entry screens need: the current tags, and a sheet that returns the chosen IDs. */
export interface TagAccess {
  readonly list: () => readonly TagSummary[];
  readonly pick: (selected: readonly string[], done: (tagIds: readonly string[]) => void) => void;
}

const translator = (i18n?: EntryLocaleSource) => (en: string, ru: string) => i18n?.getLocale() === "ru" ? ru : en;

export function entryCount(count: number, i18n?: EntryLocaleSource): string {
  if (i18n?.getLocale() !== "ru") return `${count} ${count === 1 ? "entry" : "entries"}`;
  const form = new Intl.PluralRules("ru").select(count);
  return `${count} ${form === "one" ? "запись" : form === "few" ? "записи" : "записей"}`;
}

export function tagNames(ids: readonly string[] | null | undefined, tags: readonly TagSummary[]): string[] {
  const own = new Set(ids ?? []);
  return tags.filter(t => own.has(t.tagId)).map(t => t.name);
}

/** IDs this device cannot name yet must survive an edit of the others. */
function replaceKnown(old: readonly string[], chosen: readonly string[], tags: readonly TagSummary[]): string[] {
  const known = new Set(tags.map(t => t.tagId));
  return [...old.filter(id => !known.has(id)), ...chosen];
}

function button(text: string, className: string, icon?: string): HTMLButtonElement {
  const b = el("button", { text, className });
  b.type = "button";
  if (icon) b.dataset.icon = icon;
  return b;
}

export function toggleChip(name: string, selected: boolean): HTMLButtonElement {
  const chip = button(name, "tag-chip");
  chip.setAttribute("aria-pressed", String(selected));
  if (selected) chip.dataset.icon = "check";
  return chip;
}

export function removableChip(name: string, label: string): HTMLButtonElement {
  const chip = button(name, "tag-chip tag-removable");
  chip.ariaLabel = label;
  return chip;
}

export interface TagStripHandle {
  readonly element: HTMLElement;
  setIds(ids: readonly string[]): void;
  refresh(): void;
  setDisabled(disabled: boolean): void;
}

export function createTagStrip(opts: {
  readonly ids: readonly string[];
  readonly tags: TagAccess;
  /** In the editor a chip removes its tag; on the entry card it opens the sheet. */
  readonly removable: boolean;
  readonly readOnly: boolean;
  readonly onChange: (ids: readonly string[]) => void;
  readonly i18n?: EntryLocaleSource;
}): TagStripHandle {
  const tr = translator(opts.i18n);
  const element = el("div", { className: "tag-strip" });
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", tr("Tags", "Метки"));
  let ids = opts.ids;
  let disabled = false;
  const open = () => {
    const tags = opts.tags.list();
    opts.tags.pick(tags.filter(t => ids.includes(t.tagId)).map(t => t.tagId),
      chosen => opts.onChange(replaceKnown(ids, chosen, opts.tags.list())));
  };
  const refresh = () => {
    const own = opts.tags.list().filter(t => ids.includes(t.tagId));
    element.hidden = opts.readOnly && !own.length;
    element.replaceChildren();
    for (const tag of own) {
      if (opts.readOnly) {
        element.append(el("span", { className: "tag-chip", text: tag.name }));
        continue;
      }
      const chip = opts.removable ? removableChip(tag.name, tr(`Remove tag: ${tag.name}`, `Убрать метку: ${tag.name}`))
        : button(tag.name, "tag-chip");
      chip.disabled = disabled;
      chip.addEventListener("click", opts.removable ? () => opts.onChange(ids.filter(id => id !== tag.tagId)) : open);
      element.append(chip);
    }
    if (opts.readOnly) return;
    const add = button(own.length ? tr("Tag", "Метка") : tr("Add tag", "Добавить метку"), "tag-chip tag-add", "plus");
    add.ariaLabel = tr("Add tag", "Добавить метку");
    add.disabled = disabled;
    add.addEventListener("click", open);
    element.append(add);
  };
  refresh();
  return {
    element, refresh,
    setIds(next) { ids = next; refresh(); },
    setDisabled(next) { disabled = next; refresh(); },
  };
}

export function createTagPicker(opts: {
  readonly list: () => readonly TagSummary[];
  readonly create: (name: string) => Promise<TagReply>;
  readonly explain: (code: string) => string;
  readonly i18n: EntryLocaleSource;
}) {
  const tr = translator(opts.i18n);
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog tag-picker";
  const title = el("h2");
  title.id = "tag-picker-title";
  title.tabIndex = -1;
  dialog.setAttribute("aria-labelledby", title.id);
  const done = button("", "text-action");
  const bar = el("div", { className: "sheet-bar" });
  bar.append(title, done);
  const search = el("div", { className: "search-line" });
  search.dataset.icon = "glass";
  const input = el("input", { type: "search" });
  input.maxLength = TAG_NAME_MAX;
  input.autocomplete = "off";
  input.enterKeyHint = "done";
  search.append(input);
  const error = el("p", { className: "field-error" });
  error.setAttribute("role", "alert");
  const create = button("", "tag-create", "plus");
  const choices = el("div", { className: "tag-choices" });
  dialog.append(bar, search, error, create, choices);

  let selected = new Set<string>();
  let first: readonly string[] = [];
  let accept: ((ids: readonly string[]) => void) | null = null;
  let session = 0;
  let busy = false;

  const exact = () => opts.list().find(t => normalizeTagName(t.name) === normalizeTagName(input.value));
  const matches = () => opts.list().filter(t => normalizeTagName(t.name).includes(normalizeTagName(input.value)));
  const render = () => {
    title.textContent = tr("Tags", "Метки");
    done.textContent = tr("Done", "Готово");
    input.placeholder = input.ariaLabel = tr("Find or create a tag", "Найти или создать метку");
    const name = input.value.trim().replace(/\s+/g, " ");
    create.hidden = !name || !!exact();
    create.textContent = tr(`Create tag “${name}”`, `Создать метку «${name}»`);
    done.disabled = create.disabled = busy;
    // Keep the order from opening time, so a chip does not move under the finger.
    const rank = (t: TagSummary) => first.includes(t.tagId) ? 0 : 1;
    choices.replaceChildren(...matches().sort((a, b) => rank(a) - rank(b)).map(tag => {
      const chip = toggleChip(tag.name, selected.has(tag.tagId));
      chip.disabled = busy;
      chip.addEventListener("click", () => {
        if (!selected.delete(tag.tagId)) selected.add(tag.tagId);
        input.value = "";
        render();
      });
      return chip;
    }));
  };
  const add = async (): Promise<boolean> => {
    if (busy || !input.value.trim()) return false;
    const current = session;
    busy = true;
    error.textContent = "";
    render();
    const reply = await opts.create(input.value);
    if (current !== session) return false;
    busy = false;
    if (reply.ok && reply.tagId) {
      selected.add(reply.tagId);
      first = [reply.tagId, ...first];
      input.value = "";
    } else error.textContent = opts.explain(reply.code ?? "tag_save_failed");
    render();
    return reply.ok;
  };
  const close = () => {
    session++;
    busy = false;
    accept = null;
    if (dialog.open) dialog.close();
  };
  input.addEventListener("input", () => { error.textContent = ""; render(); });
  input.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing) return;
    event.preventDefault();
    const tag = exact();
    if (!tag) return void add();
    selected.add(tag.tagId);
    input.value = "";
    render();
  });
  create.addEventListener("click", () => void add());
  done.addEventListener("click", async () => {
    // A typed name that matches nothing is meant as a new tag, not as a leftover search.
    if (input.value.trim() && !matches().length && !(await add())) return;
    const finish = accept;
    const ids = [...selected];
    close();
    finish?.(ids);
  });
  dialog.addEventListener("close", close);
  return {
    dialog, close,
    refresh: () => { if (dialog.open) render(); },
    open(ids: readonly string[], onDone: (ids: readonly string[]) => void) {
      close();
      selected = new Set(ids);
      first = ids;
      accept = onDone;
      input.value = "";
      error.textContent = "";
      render();
      dialog.showModal();
      (opts.list().length ? title : input).focus({ preventScroll: true });
    },
  };
}

export interface TagManagerHandle {
  readonly element: HTMLElement;
  update(tags: readonly TagSummary[]): void;
  close(): void;
}

export function renderTagManager(opts: {
  readonly tags: readonly TagSummary[];
  readonly readOnly: boolean;
  readonly save: (tagId: string | null, name: string, merge: boolean) => Promise<TagReply>;
  readonly remove: (tagId: string) => Promise<TagReply>;
  readonly explain: (code: string) => string;
  readonly onClose: () => void;
  readonly i18n: EntryLocaleSource;
}): TagManagerHandle {
  const tr = translator(opts.i18n);
  let tags = opts.tags;
  const element = el("section", { className: "card tag-manager" });
  const back = button(tr("Close", "Закрыть"), "screen-back", "back");
  back.addEventListener("click", opts.onClose);
  const list = el("ul", { className: "list" });
  const empty = el("p", { className: "muted", text: tr("No tags yet. Create one here or on any entry.", "Меток пока нет. Создайте метку здесь или в любой записи.") });
  const dialog = document.createElement("dialog");
  dialog.className = "modal-dialog tag-dialog";
  dialog.setAttribute("aria-labelledby", "tag-dialog-title");
  element.append(back, el("h2", { text: tr("My tags", "Мои метки") }), empty, list);
  let busy = false;

  const show = (heading: string, ...nodes: HTMLElement[]) => {
    const title = el("h2", { text: heading });
    title.id = "tag-dialog-title";
    title.tabIndex = -1;
    const close = button("", "icon-only", "xmark");
    close.ariaLabel = tr("Close", "Закрыть");
    close.addEventListener("click", () => dialog.close());
    const bar = el("div", { className: "sheet-bar" });
    bar.append(title, close);
    dialog.replaceChildren(bar, ...nodes);
    if (!dialog.open) dialog.showModal();
    title.focus({ preventScroll: true });
  };
  const run = async (action: () => Promise<TagReply>, error: HTMLElement) => {
    if (busy) return;
    busy = true;
    error.textContent = "";
    dialog.inert = true;
    const reply = await action();
    busy = false;
    dialog.inert = false;
    if (reply.ok) dialog.close();
    else error.textContent = opts.explain(reply.code ?? "tag_save_failed");
  };
  const alertLine = () => {
    const p = el("p", { className: "field-error" });
    p.setAttribute("role", "alert");
    return p;
  };
  const confirm = (heading: string, body: string, action: HTMLButtonElement, go: () => Promise<TagReply>, cancel: string, onCancel: () => void) => {
    const error = alertLine();
    action.addEventListener("click", () => void run(go, error));
    const no = button(cancel, "");
    no.addEventListener("click", onCancel);
    show(heading, el("p", { className: "muted", text: body }), error, action, no);
  };
  const edit = (tag: TagSummary | null, value = tag?.name ?? "") => {
    const label = el("label", { text: tr("Name", "Название") });
    const input = el("input", { type: "text", value });
    label.htmlFor = input.id = "tag-name";
    input.maxLength = TAG_NAME_MAX;
    input.autocomplete = "off";
    const error = alertLine();
    const save = button(tr("Save", "Сохранить"), "primary");
    const submit = () => {
      const name = input.value.trim().replace(/\s+/g, " ");
      if (!name) { error.textContent = opts.explain("tag_name_required"); return; }
      if (tag && name === tag.name) return dialog.close();
      const other = tags.find(t => t.tagId !== tag?.tagId && normalizeTagName(t.name) === normalizeTagName(name));
      if (!other) return void run(() => opts.save(tag?.tagId ?? null, name, false), error);
      if (!tag) { error.textContent = opts.explain("tag_name_taken"); return; }
      confirm(tr("Merge tags?", "Объединить метки?"),
        tr(`“${other.name}” already exists. Entries with “${tag.name}” will get the tag “${other.name}”, and “${tag.name}” will disappear.`,
          `Метка «${other.name}» уже есть. Записи с «${tag.name}» получат метку «${other.name}», а «${tag.name}» исчезнет.`),
        button(tr("Merge", "Объединить"), "primary"), () => opts.save(tag.tagId, name, true),
        tr("Choose another name", "Выбрать другое название"), () => edit(tag, name));
    };
    save.addEventListener("click", submit);
    input.addEventListener("keydown", event => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      submit();
    });
    const nodes: HTMLElement[] = [label, input, error];
    if (tag) nodes.push(el("p", { className: "muted", text: tr("The name changes in all entries", "Название изменится во всех записях") }));
    nodes.push(save);
    if (tag) {
      const del = button(tr("Delete tag", "Удалить метку"), "tag-delete");
      del.addEventListener("click", () => confirm(tr("Delete tag?", "Удалить метку?"),
        tr(`“${tag.name}” will disappear from ${entryCount(tag.count, opts.i18n)} on all your devices. The entries themselves stay.`,
          `«${tag.name}» исчезнет на всех ваших устройствах. Записей с этой меткой: ${tag.count}. Сами записи останутся.`),
        button(tr("Delete tag", "Удалить метку"), "danger"), () => opts.remove(tag.tagId), tr("Cancel", "Отмена"), () => edit(tag)));
      nodes.push(del);
    }
    show(tag ? tr("Edit tag", "Изменить метку") : tr("New tag", "Новая метка"), ...nodes);
    input.focus({ preventScroll: true });
  };
  const render = () => {
    empty.hidden = tags.length > 0;
    list.replaceChildren(...tags.map(tag => {
      const li = el("li");
      const row = button("", "tag-row", "tag");
      const text = el("span", { className: "menu-copy" });
      text.append(el("strong", { text: tag.name }),
        el("small", { text: tag.count ? entryCount(tag.count, opts.i18n) : tr("Not used", "Не используется") }));
      row.append(text);
      row.disabled = opts.readOnly;
      row.addEventListener("click", () => edit(tag));
      li.append(row);
      return li;
    }));
  };
  render();
  if (!opts.readOnly) {
    const add = button(tr("New tag", "Новая метка"), "primary", "plus");
    add.addEventListener("click", () => edit(null));
    const dock = el("div", { className: "sticky-actions" });
    dock.append(add);
    element.append(dock);
  }
  element.append(dialog);
  return { element, update(next) { tags = next; render(); }, close() { if (dialog.open) dialog.close(); } };
}
