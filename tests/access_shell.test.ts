import test from "node:test";
import assert from "node:assert/strict";
import { SingleAccountProfileGuard } from "../web/src/adapters/profile.ts";
import * as profile from "../web/src/adapters/profile.ts";

test("B19: keep the server role for this device across offline restart; never reuse it across accounts", () => {
  const store = new Map<string,string>();
  const storage = { getItem: (k:string) => store.get(k) ?? null, setItem: (k:string,v:string) => { store.set(k,v); }, removeItem: (k:string) => { store.delete(k); } };
  const a = new SingleAccountProfileGuard(storage);
  const owner = { accountId: "one", deviceAuthId: "here", username: "local", apiBaseUrl: "", isAdmin: true };
  assert.ok(a.admitAccount(owner).ok);
  const b = new SingleAccountProfileGuard(storage);
  assert.equal(b.getActiveProfile()?.isAdmin, true);
  assert.equal(b.updateRole?.("one", "other", false), false);
  assert.equal(b.updateRole?.("two", "here", false), false);
  assert.equal(a.getActiveProfile()?.isAdmin, true);
  assert.equal(b.updateRole?.("one", "here", false), true);
  assert.equal(a.getActiveProfile()?.isAdmin, false);
  a.clearProfile();
  assert.equal(b.updateRole?.("one", "here", true), false);
  const { isAdmin: _role, ...legacy } = owner;
  b.admitAccount(legacy);
  assert.equal(a.getActiveProfile()?.isAdmin, undefined);
});

test("B21: automatic labels identify browser and platform without recording a raw user agent", () => {
  const label = profile.deviceLabel;
  const ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/123.4 Safari/537.36";
  assert.equal(label?.(ua), "Chrome · Windows");
  assert.equal(label?.(ua + " Edg/123"), "Edge · Windows");
  assert.equal(label?.("Mozilla/5.0 (iPhone; CPU iPhone OS like Mac OS X) Safari/605"), "Safari · iPhone");
  assert.equal(label?.("Mozilla/5.0 (iPad; CPU OS like Mac OS X) CriOS/125 Safari/605"), "Chrome · iPad");
  assert.equal(label?.("Mozilla/5.0 (Android; Mobile) Firefox/128"), "Firefox · Android");
});

test("B22: accept an invitation code or a same-app fragment, never forward a foreign link", () => {
  const code = crypto.randomUUID();
  const from = "https://local.invalid/";
  const parse = profile.invitationCode;
  assert.ok(parse?.(`${from}#invite=${code}`, from) === code);
  assert.ok(parse?.(`  ${code}  `, from) === code);
  for (const invalid of ["", "broken", `${from}#other=${code}`, `https://else.invalid/#invite=${code}`, `${from}#invite=${code}&invite=${code}`]) {
    assert.ok(parse?.(invalid, from) === null);
  }
});
