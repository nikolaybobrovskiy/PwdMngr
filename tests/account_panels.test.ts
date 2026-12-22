import assert from "node:assert/strict";
import test from "node:test";
class NodeFake {
  tagName: string;
  children: NodeFake[] = [];
  className = "";
  type = "";
  value = "";
  disabled = false;
  hidden = false;
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  private text = "";
  private listeners: Record<string, Array<(e: any) => void>> = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.text + this.children.map((n) => n.textContent).join("");
  }
  set textContent(v: string) {
    this.text = v;
    this.children = [];
  }
  append(...nodes: NodeFake[]) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes: NodeFake[]) {
    this.text = "";
    this.children = nodes;
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener(k: string, f: (e: any) => void) {
    (this.listeners[k] ??= []).push(f);
  }
  click() {
    if (!this.disabled) for (const f of this.listeners.click ?? []) f({ preventDefault() {} });
  }
  all(): NodeFake[] {
    return this.children.flatMap((n) => [n, ...n.all()]);
  }
}
(globalThis as any).document = { createElement: (tag: string) => new NodeFake(tag) };
const { renderPasswordPanel, renderDevicesPanel } = await import("../web/src/ui/accountPanels.ts");
const button = (r: NodeFake, s: string) => {
  const a = r.all().filter((n) => n.tagName === "BUTTON" && n.textContent === s);
  assert.equal(a.length, 1, s);
  return a[0];
};
const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};
test("B20: Unicode capitals reach the same policy as registration; a letter is not a symbol", async () => {
  let calls = 0;
  const h = renderPasswordPanel({
    locale: "ru",
    online: true,
    onClose() {},
    onVault() {},
    onChange: async () => {
      calls++;
      return { ok: true, quickUnlockDisabled: true };
    },
  });
  const r = h.element as unknown as NodeFake;
  const inputs = r.all().filter((n) => n.tagName === "INPUT");
  inputs[0].value = crypto.randomUUID();
  inputs[1].value = inputs[2].value = "A1" + "я".repeat(14);
  button(r, "Сменить пароль").click();
  assert.equal(calls, 0, "non-Latin letters do not count as punctuation");
  inputs[1].value = inputs[2].value = "Ё1!" + "я".repeat(14);
  button(r, "Сменить пароль").click();
  await tick();
  assert.equal(calls, 1);
  assert.match(r.textContent, /Профиль → Блокировка/);
});
test("password: raw values submitted once, success offers vault", async () => {
  let calls: string[][] = [];
  let vault = 0;
  const h = renderPasswordPanel({
    locale: "en",
    online: true,
    onClose() {},
    onVault() {
      vault++;
    },
    onChange: async (...a) => {
      calls.push(a);
      return { ok: true, quickUnlockDisabled: true };
    },
  });
  const r = h.element as unknown as NodeFake;
  const inputs = r.all().filter((n) => n.tagName === "INPUT");
  inputs[0].value = " current ";
  inputs[1].value = " Strong-password1! ";
  inputs[2].value = " Strong-password1! ";
  button(r, "Change password").click();
  await tick();
  assert.deepEqual(calls, [[" current ", " Strong-password1! ", " Strong-password1! "]]);
  assert.match(r.textContent, /quick unlock/i);
  button(r, "Go to vault").click();
  assert.equal(vault, 1);
});
test("devices: current first, revoke exact id after warning and refresh", async () => {
  const calls: any[] = [];
  const devices = [
    {
      deviceAuthId: "other",
      deviceLabel: "Chrome · Windows",
      createdAt: "2026-01-02T12:00:00Z",
      isCurrentDevice: false,
    },
    {
      deviceAuthId: "current",
      deviceLabel: "Chrome · Windows",
      createdAt: "2026-01-01T10:00:00Z",
      isCurrentDevice: true,
    },
  ];
  const h = renderDevicesPanel({
    locale: "en",
    online: true,
    accountId: "x",
    onClose() {},
    onAccount() {},
    call: async (req) => {
      calls.push(req);
      return req.kind === "devices" ? { ok: true, kind: "devices", devices } : { ok: true, kind: "revoke" };
    },
  });
  const r = h.element as unknown as NodeFake;
  await tick();
  const rows = r.all().filter((n) => n.className === "access-device");
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /current/i);
  button(rows[1], "Details").click();
  assert.match(r.textContent, /notification/i);
  r.all().find((n) => n.tagName === "INPUT")!.value = "pw";
  button(r, "Disconnect").click();
  await tick();
  assert.deepEqual(calls[1], { kind: "revoke", targetDeviceAuthId: "other", password: "pw" });
  assert.equal(calls.filter((x) => x.kind === "devices").length, 2);
});

test("password: uncertainty prevents repeat and disposal suppresses late response", async () => {
  let resolve: any;
  let calls = 0;
  const h = renderPasswordPanel({
    locale: "ru",
    online: true,
    onClose() {},
    onVault() {
      throw Error("late");
    },
    onChange: () => {
      calls++;
      return new Promise((r) => (resolve = r));
    },
  });
  const r = h.element as unknown as NodeFake;
  const i = r.all().filter((n) => n.tagName === "INPUT");
  i[0].value = "old";
  i[1].value = i[2].value = "Long-password123!";
  const submit = button(r, "Сменить пароль");
  submit.click();
  submit.click();
  assert.equal(calls, 1);
  resolve({ ok: false, code: "unknown" });
  await tick();
  assert.match(r.textContent, /Результат неизвестен/);
  assert.equal(r.all().filter((n) => n.tagName === "INPUT").length, 0);
  h.setOnline(true);
  assert.equal(calls, 1);
  h.dispose();
  assert.equal(r.children.length, 0);
});
test("devices: stale result after dispose never renders or calls navigation", async () => {
  let resolve: any;
  let navigation = 0;
  const h = renderDevicesPanel({
    locale: "ru",
    online: true,
    accountId: "x",
    onClose() {
      navigation++;
    },
    onAccount() {
      navigation++;
    },
    call: () => new Promise((r) => (resolve = r)),
  });
  const r = h.element as unknown as NodeFake;
  h.dispose();
  resolve({
    ok: true,
    kind: "devices",
    devices: [
      { deviceAuthId: "x", deviceLabel: "fake", createdAt: "2026-01-01T10:00:00Z", isCurrentDevice: true },
    ],
  });
  await tick();
  assert.equal(r.children.length, 0);
  assert.equal(navigation, 0);
});
test("devices: uncertain revocation is never replayed", async () => {
  let count = 0;
  const h = renderDevicesPanel({
    locale: "en",
    online: true,
    accountId: "x",
    onClose() {},
    onAccount() {},
    call: async (req) => {
      if (req.kind === "devices")
        return {
          ok: true,
          kind: "devices",
          devices: [
            {
              deviceAuthId: "other",
              deviceLabel: "Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537",
              createdAt: "2026-01-01T10:00:00Z",
              isCurrentDevice: false,
            },
          ],
        };
      count++;
      return { ok: false, code: "uncertain" };
    },
  });
  const r = h.element as unknown as NodeFake;
  await tick();
  assert.match(r.textContent, /Chrome · Windows/);
  button(r, "Details").click();
  r.all().find((n) => n.tagName === "INPUT")!.value = "pw";
  button(r, "Disconnect").click();
  await tick();
  assert.match(r.textContent, /result is unknown/i);
  button(r, "Disconnect").click();
  h.setOnline(true);
  assert.equal(count, 1);
});

test("current browser routes only to account, not revoke", async () => {
  let account = 0;
  let calls = 0;
  const h = renderDevicesPanel({
    locale: "ru",
    online: true,
    accountId: "x",
    onClose() {},
    onAccount() {
      account++;
    },
    call: async () => {
      calls++;
      return {
        ok: true,
        kind: "devices",
        devices: [
          {
            deviceAuthId: "self",
            deviceLabel: "Firefox · Linux",
            createdAt: "2026-01-01T10:00:00Z",
            isCurrentDevice: true,
          },
        ],
      };
    },
  });
  const r = h.element as unknown as NodeFake;
  await tick();
  button(r, "Подробнее").click();
  assert.match(r.textContent, /Профиль → Аккаунт/);
  assert.equal(r.all().filter((n) => n.textContent === "Отключить").length, 0);
  button(r, "Перейти в аккаунт").click();
  assert.equal(account, 1);
  assert.equal(calls, 1);
});
test("password: mismatch blocks submission, failure never claims success", async () => {
  let count = 0;
  const h = renderPasswordPanel({
    locale: "en",
    online: true,
    onClose() {},
    onVault() {},
    onChange: async () => {
      count++;
      return { ok: false, code: "invalid_current_password" };
    },
  });
  const r = h.element as unknown as NodeFake;
  let i = r.all().filter((n) => n.tagName === "INPUT");
  i[0].value = "bad";
  i[1].value = "Long-password123!";
  i[2].value = "different";
  button(r, "Change password").click();
  assert.equal(count, 0);
  assert.match(r.textContent, /do not match/);
  i[2].value = i[1].value;
  button(r, "Change password").click();
  await tick();
  assert.equal(count, 1);
  assert.match(r.textContent, /Incorrect current/);
  assert.doesNotMatch(r.textContent, /Master password changed/);
});
