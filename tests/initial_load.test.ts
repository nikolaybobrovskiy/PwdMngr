import assert from "node:assert/strict";
import test from "node:test";
import { InitialLoadGate, isInitialLoad, runInitialLoad } from "../web/src/worker/initialLoad.ts";

// Synthetic runtime: no network, no IndexedDB. Pages are scripted; a page may fail.
function fakeRuntime(pages: Array<"ok" | "fail">, opts: { unreadable?: number } = {}) {
  const posted: string[] = [];
  let unlocked = true;
  let lastSyncAt: string | null = null;
  let failed = false;
  let idleResolve: () => void = () => {};
  const rt = {
    locks: 0,
    posted,
    triggerSyncNow() {
      failed = false;
      void (async () => {
        await Promise.resolve();
        for (const p of pages) {
          await Promise.resolve();
          rt.onStateChange(); // intermediate state between pages
          if (p === "fail") { failed = true; idleResolve(); return; }
        }
        lastSyncAt = "2026-12-22T00:00:00Z";
        rt.onStateChange();
        idleResolve();
      })();
    },
    whenIdle() { return new Promise<void>((r) => { idleResolve = r; }); },
    getSyncProgress() { return { lastSyncAt, failed }; },
    isUnlockedInMemory() { return unlocked; },
    lock() { unlocked = false; rt.locks += 1; },
    countUnreadableRecords: async () => opts.unreadable ?? 0,
    onStateChange: () => {},
  };
  return rt;
}

test("B1: new device only becomes visible after full successful exchange", async () => {
  const gate = new InitialLoadGate();
  const rt = fakeRuntime(["ok", "ok", "ok"]);
  const shown: number[] = [];
  rt.onStateChange = () => { if (gate.mayPublish(rt)) shown.push(1); };
  gate.begin(rt);
  assert.equal(gate.blocksCommand("save_draft_entry"), true);
  const res = await runInitialLoad(rt, gate);
  assert.equal(res.ok, true);
  assert.equal(shown.length, 0, "no partial state while loading");
  assert.equal(gate.mayPublish(rt), true);
  assert.equal(gate.blocksCommand("save_draft_entry"), false);
});

test("B1: second-page failure locks runtime, publishes nothing, blocks edits/unlock", async () => {
  const gate = new InitialLoadGate();
  const rt = fakeRuntime(["ok", "fail"]);
  let shown = 0;
  rt.onStateChange = () => { if (gate.mayPublish(rt)) shown += 1; };
  gate.begin(rt);
  const res = await runInitialLoad(rt, gate);
  assert.deepEqual(res, { ok: false, code: "initial_load_failed" });
  assert.equal(shown, 0);
  assert.equal(rt.locks, 1);
  assert.equal(rt.isUnlockedInMemory(), false);
  assert.equal(gate.mayPublish(rt), false, "failed runtime never published");
  assert.equal(gate.isFailed(rt), true);
  for (const c of ["unlock", "save_draft_entry", "delete_entry", "sync_now", "search"]) {
    assert.equal(gate.blocksCommand(c), true, c);
  }
});

test("B1: whenIdle with stale success flag but no lastSyncAt is not success", async () => {
  const gate = new InitialLoadGate();
  const rt = fakeRuntime([]);
  rt.getSyncProgress = () => ({ lastSyncAt: null, failed: false });
  gate.begin(rt);
  const res = await runInitialLoad(rt, gate);
  assert.equal(res.ok, false);
});

test("B1: unreadable records after sync fail closed", async () => {
  const gate = new InitialLoadGate();
  const rt = fakeRuntime(["ok"], { unreadable: 1 });
  gate.begin(rt);
  const res = await runInitialLoad(rt, gate);
  assert.equal(res.ok, false);
  assert.equal(rt.locks, 1);
});

test("B1: superseded runtime (restart) cannot complete the gate", async () => {
  const gate = new InitialLoadGate();
  const a = fakeRuntime(["ok"]);
  const b = fakeRuntime(["ok"]);
  gate.begin(a);
  const pa = runInitialLoad(a, gate);
  gate.begin(b);
  const ra = await pa;
  assert.equal(ra.ok, false);
  assert.equal(gate.mayPublish(a), false);
  assert.equal(gate.mayPublish(b), false);
  assert.equal((await runInitialLoad(b, gate)).ok, true);
  assert.equal(gate.mayPublish(b), true);
});

test("B1: completed local copy of same account is not an initial load; other account rejected", () => {
  assert.equal(isInitialLoad(undefined, "acc1"), "initial");
  assert.equal(isInitialLoad("acc1", "acc1"), "existing");
  assert.equal(isInitialLoad("acc2", "acc1"), "another_account_present");
});
