import assert from "node:assert/strict";
import test from "node:test";
import { tryAcquireExclusiveUnlockLock } from "../web/src/adapters/tabLock.ts";
import { createCopyAction, selectRows } from "../web/src/ui/vaultActions.ts";

// No browser clipboard is used. A pending write must never look successful.
test("B6/B27: only a confirmed password write gets the password hint", async () => {
  const pending = Promise.withResolvers<void>();
  const writes: string[] = [];
  const states: string[] = [];
  const copy = createCopyAction((value) => { writes.push(value); return pending.promise; },
    (state) => states.push(state));
  const done = copy.run("example", "Password", true);
  assert.deepEqual(states, ["pending"]);
  pending.resolve();
  await done;
  assert.deepEqual(states, ["pending", "password"]);
  assert.deepEqual(writes, ["example"]);
  copy.reset();
  assert.deepEqual(writes, ["example"], "reset is not a clipboard write");
});

test("B6/B27: failure, unavailable API, retry, and delayed results after leaving", async () => {
  const pending = Promise.withResolvers<void>();
  const attempts = [() => Promise.reject(new Error()), () => { throw new Error(); },
    () => Promise.resolve(), () => pending.promise];
  const states: string[] = [];
  const copy = createCopyAction(() => attempts.shift()!(), (state) => states.push(state));
  await copy.run("example", "Password", true);
  await copy.run("example", "Password", true);
  await copy.run("0012", "Code");
  const old = copy.run("example", "Password", true);
  copy.reset();
  pending.resolve();
  await old;
  assert.deepEqual(states, ["pending", "failed", "pending", "failed", "pending", "copied", "pending"]);
});

test("B17: recent entries retain recent order but must also match the active search", () => {
  const a = { entryId: "a", favorite: true }, b = { entryId: "b", favorite: false };
  const c = { entryId: "c", favorite: false };
  assert.deepEqual(selectRows("recent", [a, b], [c, b, a]), [b, a]);
  assert.deepEqual(selectRows("recent", [], [c, b, a]), []);
  assert.deepEqual(selectRows("favorites", [a, b], [b, a]), [a]);
  assert.deepEqual(selectRows("all", [a, b], [c]), [a, b]);
});

test("A11: a browser without the lock API cannot prove exclusive ownership", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: {} });
    const result = await tryAcquireExclusiveUnlockLock();
    assert.equal(result.acquired, false);
    result.release();
  } finally {
    if (original) Object.defineProperty(globalThis, "navigator", original);
    else Reflect.deleteProperty(globalThis, "navigator");
  }
});
