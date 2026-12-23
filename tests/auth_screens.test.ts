import { test } from 'node:test';
import assert from 'node:assert/strict';

class Element {
  tagName: string; children: Element[] = []; parentElement: Element | null = null;
  hidden = false; disabled = false; value = ''; textContent = ''; className = '';
  type = ''; placeholder = ''; autocomplete = ''; id = ''; htmlFor = '';
  attributes: Record<string, string> = {}; listeners: Record<string, (() => void)[]> = {};
  constructor(tag: string) { this.tagName = tag.toUpperCase(); }
  append(...nodes: Element[]) { for (const n of nodes) { n.parentElement?.removeChild(n); n.parentElement = this; this.children.push(n); } }
  removeChild(n: Element) { this.children = this.children.filter(x => x !== n); n.parentElement = null; }
  setAttribute(k: string, v: string) { this.attributes[k] = v; }
  addEventListener(k: string, fn: () => void) { (this.listeners[k] ??= []).push(fn); }
  click(): void { if (this.className === 'choice-title') return this.parentElement?.click(); if (!this.disabled) for (const fn of this.listeners.click ?? []) fn(); }
  dispatch(k: string) { for (const fn of this.listeners[k] ?? []) fn(); }
}
(globalThis as any).document = { createElement: (tag: string) => new Element(tag) };
const controls = () => ({ passInput: new Element('input'), authUserInput: new Element('input'), authInviteInput: new Element('input'), bootstrapBtn: new Element('button'), unlockBtn: new Element('button'), unlockDeviceAuthBtn: new Element('button'), onlineSignInBtn: new Element('button'), registerInviteBtn: new Element('button') });
const base = { mode: 'start' as const, busy: false, online: true, allowTestBootstrap: false, deviceAuth: false };
const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)];
const visible = (el: Element): boolean => !el.hidden && (!el.parentElement || visible(el.parentElement));
const find = (root: Element, text: string) => { const el = all(root).find(x => x.textContent === text && visible(x)); assert.ok(el, `visible ${text}`); return el!; };

test('start offers two paths without exposing inputs', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  const c = controls(); const ui = createAuthScreens({ ...c, preview: async () => ({ valid: true }), i18n: { getLocale: () => 'en' } } as any);
  ui.update(base); const root = ui.element as unknown as Element;
  find(root, 'Sign in'); find(root, 'I have an invitation');
  find(root, 'Personal vault');
  assert.ok(all(root).some(n => visible(n) && n.className === 'key-art'));
  assert.ok(all(root).filter(n => visible(n) && n.className === 'choice-caption').length === 2);
  assert.ok(!all(root).some(n => visible(n) && n.tagName === 'INPUT'));
  assert.equal(visible(c.passInput), false); assert.equal(visible(c.authUserInput), false);
  assert.equal(visible(c.bootstrapBtn), false);
});

test('invite validates Unicode password and clears credentials on back', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  const c = controls(); const ui = createAuthScreens({ ...c, preview: async () => ({ valid: true }), i18n: { getLocale: () => 'en' } } as any);
  ui.update(base); const root = ui.element as unknown as Element;
  find(root, 'I have an invitation').click();
  assert.ok(visible(c.authInviteInput) && !visible(c.passInput));
  c.authInviteInput.value = 'invite'; c.authInviteInput.dispatch('input');
  find(root, 'Check invitation').click(); await Promise.resolve();
  assert.ok(visible(c.passInput) && !visible(c.authInviteInput));
  c.authUserInput.value = 'person'; c.passInput.value = 'Ёжикёжикёжик1!a';
  const repeat = all(root).find(x => x.autocomplete === 'new-password' && x !== c.passInput)!;
  repeat.value = c.passInput.value; repeat.dispatch('input');
  assert.equal(ui.canRegister(), true); assert.equal(c.registerInviteBtn.disabled, false);
  for (const [password, valid] of [['A1!' + 'x'.repeat(11), false], ['A1!' + 'x'.repeat(12), true], ['A1!' + 'x'.repeat(125), true], ['A1!' + 'x'.repeat(126), false], ['Ёжикёжикёжик1 а', false]]) {
    c.passInput.value = String(password); repeat.value = String(password); repeat.dispatch('input'); assert.equal(ui.canRegister(), valid, `password policy: ${String(password).length}`);
  }
  repeat.value = 'different'; repeat.dispatch('input'); assert.equal(ui.canRegister(), false);
  find(root, 'Back').click(); assert.equal(c.passInput.value, ''); assert.equal(c.authInviteInput.value, ''); assert.equal(repeat.value, '');
});

test('B22: invitation links prefill registration only when signed out; back drops the code', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  const c = controls(); const ui = createAuthScreens({ ...c, preview: async () => ({ valid: true }), i18n: { getLocale: () => 'en' } } as any);
  const root = ui.element as unknown as Element;
  const invite = crypto.randomUUID();
  ui.update(base);
  await ui.openInvitation(invite);
  assert.ok(visible(c.authUserInput) && !visible(c.authInviteInput) && c.authInviteInput.value === invite, 'expected registration with selected invite');
  assert.equal(c.registerInviteBtn.disabled, true);
  find(root, 'Back')!.click();
  assert.equal(c.authInviteInput.value, '');
  ui.update({ ...base, mode: 'unlock' });
  ui.openInvitation(invite);
  assert.ok(!visible(c.authInviteInput) && !c.authInviteInput.value);
});

test('B20: reauthorization uses the fixed login name and no device-only action', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  const c = controls(); const ui = createAuthScreens({ ...c, preview: async () => ({ valid: true }), i18n: { getLocale: () => 'en' } } as any);
  const fixed = { ...base, mode: 'reauth' as const, username: 'owner', deviceAuth: true };
  ui.update(fixed);
  assert.equal(c.authUserInput.value, 'owner');
  assert.equal((c.authUserInput as unknown as HTMLInputElement).readOnly, true);
  assert.ok(!visible(c.unlockDeviceAuthBtn));
  ui.update({ ...base, mode: 'start' });
  assert.equal(c.authUserInput.value, '');
  assert.equal((c.authUserInput as unknown as HTMLInputElement).readOnly, false);
});

test('mode, busy, offline, locale and device gates update', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  let locale = 'en'; const c = controls(); const ui = createAuthScreens({ ...c, preview: async () => ({ valid: true }), i18n: { getLocale: () => locale } } as any);
  const root = ui.element as unknown as Element;
  ui.update(base); find(root, 'Sign in').click(); find(root, 'Is this someone else’s device?');
  c.passInput.value = 'secret'; c.authUserInput.value = 'person';
  ui.update({ ...base, online: false }); assert.equal(c.onlineSignInBtn.disabled, true);
  locale = 'ru'; ui.update(base); find(root, 'Это чужое устройство?');
  ui.update({ ...base, mode: 'unlock', deviceAuth: true }); assert.equal(c.passInput.value, ''); assert.equal(visible(c.unlockDeviceAuthBtn), true);
  ui.update({ ...base, mode: 'unlock', deviceAuth: false, busy: true }); assert.equal(visible(c.unlockDeviceAuthBtn), false); assert.equal(c.passInput.disabled, true);
  ui.update({ ...base, mode: 'hidden' }); assert.equal(root.hidden, true);
  ui.update({ ...base, allowTestBootstrap: true }); assert.equal(visible(c.bootstrapBtn), true);
  assert.equal(visible(c.passInput), false);
  c.passInput.value = 'synthetic'; ui.update({ ...base, mode: 'unlock', allowTestBootstrap: true }); assert.equal(c.passInput.value, '');
});

test('B2/B3: stale preview cannot replace the next screen and an admin link shows the right form', async () => {
  const { createAuthScreens } = await import('../web/src/ui/authScreens.ts');
  const c = controls();
  const pending = Promise.withResolvers<{ valid: boolean; admin: boolean }>();
  const ui = createAuthScreens({ ...c, preview: () => pending.promise, i18n: { getLocale: () => 'ru' } } as any);
  ui.update(base);
  const root = ui.element as unknown as Element;
  const previous = ui.openInvitation(crypto.randomUUID());
  find(root,'Назад').click();
  pending.resolve({valid:true,admin:true}); await previous;
  find(root,'Личное хранилище'); assert.equal(c.authInviteInput.value,'');
  await ui.openInvitation(crypto.randomUUID());
  find(root,'Аккаунт администратора'); find(root,'Создать аккаунт администратора');
  assert.ok(!visible(c.authInviteInput) && visible(c.authUserInput));
});
