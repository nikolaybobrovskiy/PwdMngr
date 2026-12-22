import assert from "node:assert/strict";
import test from "node:test";

class FakeNode {
  tagName: string;
  children: FakeNode[] = [];
  parent: FakeNode | null = null;
  className = "";
  value = "";
  type = "";
  disabled = false;
  hidden = false;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  ownText = "";
  listeners: Record<string, Array<() => void>> = {};
  constructor(tag: string) {
    this.tagName = tag.toUpperCase();
  }
  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    this.children = [];
    this.ownText = v;
  }
  append(...nodes: FakeNode[]) {
    for (const n of nodes) {
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: FakeNode[]) {
    this.children = [];
    this.ownText = "";
    this.append(...nodes);
  }
  setAttribute(k: string, v: string) {
    this.attrs[k] = v;
  }
  addEventListener(k: string, fn: () => void) {
    (this.listeners[k] ??= []).push(fn);
  }
  click() {
    if (!this.disabled) for (const fn of this.listeners.click ?? []) fn();
  }
  all(): FakeNode[] {
    return this.children.flatMap((n) => [n, ...n.all()]);
  }
}
(globalThis as any).document = { createElement: (tag: string) => new FakeNode(tag) };
(globalThis as any).location = { origin: "https://example.test", pathname: "/app" };
let copies: string[] = [];
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {
    clipboard: {
      writeText: async (s: string) => {
        copies.push(s);
      },
    },
  },
});
const module = await import("../web/src/ui/familyPanel.ts");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const button = (root: FakeNode, text: string) => {
  const matches = root.all().filter((n) => n.tagName === "BUTTON" && n.textContent === text);
  assert.equal(matches.length, 1, text);
  return matches[0];
};

test("family panel renders a single title and loads only family metadata", async () => {
  assert.ok(module, "family panel must be implemented");
  const calls: string[] = [];
  const panel = module.renderFamilyPanel({
    locale: "en",
    online: true,
    accountId: "self",
    onClose() {},
    onAccount() {},
    call: async (r: any) => {
      calls.push(r.kind);
      return r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" };
    },
  });
  await tick();
  const root = panel.element as unknown as FakeNode;
  assert.equal(root.all().filter((n) => n.tagName === "H1" && n.textContent === "Family").length, 1);
  assert.deepEqual(calls.sort(), ["invites", "members"]);
  panel.dispose();
});

const member = (accountId: string, username: string, isAdmin = false, enabled = true) => ({
  accountId,
  username,
  isAdmin,
  enabled,
  createdAt: "2026-01-01T00:00:00Z",
});
const invitation = (inviteId: string, createdAt: string, extra: Record<string, unknown> = {}) => ({
  inviteId,
  createdAt,
  expiresAt: "2099-01-01T00:00:00Z",
  redeemedAt: null,
  cancelledAt: null,
  ...extra,
});
async function fixture(extra: Record<string, any> = {}) {
  const requests: any[] = [];
  const handler =
    extra.handler ??
    (async (r: any) =>
      r.kind === "members"
        ? {
            ok: true,
            kind: "members",
            members: [member("self", "Me"), member("admin", "Admin", true), member("user", "Alice")],
          }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", serverNow: "2026-01-01T00:00:00Z", invites: [] }
          : { ok: true, kind: r.kind });
  const panel = module.renderFamilyPanel({
    locale: extra.locale ?? "en",
    online: true,
    accountId: "self",
    onClose() {},
    onAccount() {},
    startInvite: extra.startInvite,
    call: async (r: any) => {
      requests.push(r);
      return handler(r);
    },
  });
  await tick();
  return { panel, root: panel.element as unknown as FakeNode, requests };
}
const cls = (root: FakeNode, name: string) => root.all().filter((n) => n.className.split(" ").includes(name));

test("only ordinary other members have controls; toggle confirms once without password", async () => {
  const f = await fixture();
  const cards = cls(f.root, "family-member");
  assert.equal(cards.length, 3);
  assert.equal(cards[0].all().filter((n) => n.tagName === "BUTTON").length, 0);
  assert.equal(cards[1].all().filter((n) => n.tagName === "BUTTON").length, 0);
  button(cards[2], "Suspend").click();
  assert.equal(f.requests.length, 2);
  assert.equal(
    cls(f.root, "family-dialog")[0]
      .all()
      .filter((n) => n.tagName === "INPUT").length,
    0,
  );
  button(f.root, "Confirm").click();
  await tick();
  assert.deepEqual(f.requests[2], { kind: "setEnabled", targetAccountId: "user", enabled: false });
  f.panel.dispose();
});

test("removal requires matching name and password in one warning", async () => {
  const f = await fixture();
  button(f.root, "Remove").click();
  let inputs = cls(f.root, "family-dialog")[0]
    .all()
    .filter((n) => n.tagName === "INPUT");
  assert.equal(inputs.length, 2);
  inputs[0].value = "Wrong";
  inputs[1].value = "synthetic-password";
  button(f.root, "Remove permanently").click();
  assert.equal(f.requests.length, 2);
  inputs = cls(f.root, "family-dialog")[0]
    .all()
    .filter((n) => n.tagName === "INPUT");
  inputs[0].value = "Alice";
  inputs[1].value = "synthetic-password";
  button(f.root, "Remove permanently").click();
  await tick();
  assert.deepEqual(f.requests[2], {
    kind: "deleteMember",
    targetAccountId: "user",
    targetUsername: "Alice",
    password: "synthetic-password",
  });
  assert.equal(inputs[1].value, "");
  f.panel.dispose();
});

test("invitations are ordered active first then history, cancellation targets selected id", async () => {
  const invitations = [
    invitation("used", "2025-03-01T00:00:00Z", { redeemedAt: "2025-03-02T00:00:00Z" }),
    invitation("old", "2025-01-01T00:00:00Z"),
    invitation("new", "2025-02-01T00:00:00Z"),
    invitation("expired", "2025-04-01T00:00:00Z", { expiresAt: "2025-04-02T00:00:00Z" }),
  ];
  const f = await fixture({
    handler: async (r: any) =>
      r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", invites: invitations, serverNow: "2026-01-01T00:00:00Z" }
          : { ok: true, kind: r.kind },
  });
  const cards = cls(f.root, "family-invite");
  assert.match(cards[0].textContent, /2\/1\/2025/);
  assert.match(cards[1].textContent, /1\/1\/2025/);
  assert.match(cards[2].textContent, /Expired/);
  assert.match(cards[3].textContent, /Used/);
  button(cards[0], "Cancel invitation").click();
  assert.match(cls(f.root, "family-dialog")[0].textContent, /2\/1\/2025/);
  button(f.root, "Confirm cancellation").click();
  await tick();
  assert.deepEqual(f.requests[2], { kind: "cancelInvite", inviteId: "new" });
  f.panel.dispose();
});

test("explicit one-time creation and fake clipboard; mask removes link and late results", async () => {
  copies = [];
  let resolveIssue: (x: any) => void = () => {};
  const issued = new Promise((resolve) => {
    resolveIssue = resolve;
  });
  const f = await fixture({
    startInvite: true,
    handler: async (r: any) =>
      r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
          : issued,
  });
  assert.equal(f.requests.length, 2);
  button(f.root, "Create link").click();
  button(f.root, "Create link").click();
  assert.equal(f.requests.filter((r) => r.kind === "issueInvite").length, 1);
  resolveIssue({ ok: true, kind: "issueInvite", token: "a +/", inviteId: "i", expiresAt: "2099-01-01" });
  await tick();
  const input = cls(f.root, "family-link")[0];
  assert.equal(input.value, "https://example.test/app#invite=a%20%2B%2F");
  assert.deepEqual(copies, []);
  button(f.root, "Copy link").click();
  await tick();
  assert.deepEqual(copies, ["https://example.test/app#invite=a%20%2B%2F"]);
  const latest = cls(f.root, "family-link")[0];
  f.panel.mask();
  assert.equal(latest.value, "");
  assert.equal(cls(f.root, "family-link").length, 0);
  f.panel.dispose();
});

test("late issue response after mask is discarded and controls recover", async () => {
  let resolveIssue: (x: any) => void = () => {};
  const issued = new Promise((resolve) => {
    resolveIssue = resolve;
  });
  const f = await fixture({
    startInvite: true,
    handler: async (r: any) =>
      r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
          : issued,
  });
  button(f.root, "Create link").click();
  f.panel.mask();
  resolveIssue({ ok: true, kind: "issueInvite", token: "never-show", inviteId: "i", expiresAt: "2099" });
  await tick();
  assert.equal(cls(f.root, "family-link").length, 0);
  assert.equal(button(f.root, "Create invitation").disabled, false);
  f.panel.dispose();
});

test("B22: a lost issue response requires a successful list check before another invitation", async () => {
  let reachable = true;
  const f = await fixture({
    startInvite: true,
    handler: async (r: any) => {
      if (r.kind === "members") return { ok: true, kind: "members", members: [] };
      if (r.kind === "invites" && reachable)
        return { ok: true, kind: "invites", invites: [], serverNow: new Date().toISOString() };
      return { ok: false, code: "offline", uncertain: r.kind === "issueInvite" };
    },
  });
  button(f.root, "Create link").click();
  await tick();
  assert.equal(cls(f.root, "family-issue").length, 0);
  assert.equal(button(f.root, "Create invitation").disabled, true);
  reachable = false;
  button(f.root, "Refresh list").click();
  await tick();
  assert.equal(button(f.root, "Create invitation").disabled, true);
  reachable = true;
  button(f.root, "Refresh list").click();
  await tick();
  assert.equal(button(f.root, "Create invitation").disabled, false);
  assert.equal(f.requests.filter((r) => r.kind === "issueInvite").length, 1);
  f.panel.dispose();
});

test("uncertain creation is not replayed; Russian message advises checking list", async () => {
  const f = await fixture({
    locale: "ru",
    startInvite: true,
    handler: async (r: any) =>
      r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
          : { ok: false, code: "uncertain" },
  });
  button(f.root, "Создать ссылку").click();
  await tick();
  assert.equal(f.requests.filter((r) => r.kind === "issueInvite").length, 1);
  assert.match(f.root.textContent, /Проверьте список/);
  assert.doesNotMatch(f.root.textContent, /uncertain/);
  f.panel.dispose();
});

test("clipboard rejection is reported without leaking after close", async () => {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      clipboard: {
        writeText: async () => {
          throw new Error("denied");
        },
      },
    },
  });
  try {
    const f = await fixture({
      startInvite: true,
      handler: async (r: any) =>
        r.kind === "members"
          ? { ok: true, kind: "members", members: [] }
          : r.kind === "invites"
            ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
            : { ok: true, kind: "issueInvite", token: "token", inviteId: "i", expiresAt: "2099" },
    });
    button(f.root, "Create link").click();
    await tick();
    button(f.root, "Copy link").click();
    await tick();
    assert.match(f.root.textContent, /Could not copy/);
    const input = cls(f.root, "family-link")[0];
    button(f.root, "Done").click();
    assert.equal(input.value, "");
    assert.equal(cls(f.root, "family-link").length, 0);
    f.panel.dispose();
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (s: string) => {
            copies.push(s);
          },
        },
      },
    });
  }
});

test("dispose discards pending creation; offline prevents mutations", async () => {
  let resolveIssue: (x: any) => void = () => {};
  const issued = new Promise((resolve) => {
    resolveIssue = resolve;
  });
  const f = await fixture({
    startInvite: true,
    handler: async (r: any) =>
      r.kind === "members"
        ? { ok: true, kind: "members", members: [] }
        : r.kind === "invites"
          ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
          : issued,
  });
  f.panel.setOnline(false);
  assert.equal(button(f.root, "Create link").disabled, true);
  f.panel.setOnline(true);
  button(f.root, "Create link").click();
  f.panel.dispose();
  resolveIssue({ ok: true, kind: "issueInvite", token: "late", inviteId: "i", expiresAt: "2099" });
  await tick();
  assert.equal(f.root.all().length, 0);
});

test("mask during pending clipboard suppresses late notice and restores controls", async () => {
  let finish: () => void = () => {};
  const writing = new Promise<void>((resolve) => {
    finish = resolve;
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: () => writing } },
  });
  try {
    const f = await fixture({
      startInvite: true,
      handler: async (r: any) =>
        r.kind === "members"
          ? { ok: true, kind: "members", members: [] }
          : r.kind === "invites"
            ? { ok: true, kind: "invites", invites: [], serverNow: "2026-01-01T00:00:00Z" }
            : { ok: true, kind: "issueInvite", token: "token", inviteId: "i", expiresAt: "2099" },
    });
    button(f.root, "Create link").click();
    await tick();
    button(f.root, "Copy link").click();
    f.panel.mask();
    finish();
    await tick();
    assert.doesNotMatch(f.root.textContent, /Copied/);
    assert.equal(button(f.root, "Create invitation").disabled, false);
    f.panel.dispose();
  } finally {
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        clipboard: {
          writeText: async (s: string) => {
            copies.push(s);
          },
        },
      },
    });
  }
});
