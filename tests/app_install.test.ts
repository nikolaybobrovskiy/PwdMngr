import assert from "node:assert/strict";
import test from "node:test";

import { createAppInstallController, detectInstallPlatform } from "../web/src/adapters/appInstall.ts";

function fakeEnv(standalone = false) {
  const listeners = new Map<string, Set<EventListener>>();
  const mqlListeners = new Set<EventListener>();
  let isStandalone = standalone;
  return {
    addEventListener(type: string, listener: EventListener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      listeners.get(type)?.delete(listener);
    },
    matchMedia() {
      return {
        get matches() {
          return isStandalone;
        },
        addEventListener(_type: string, listener: EventListener) {
          mqlListeners.add(listener);
        },
        removeEventListener(_type: string, listener: EventListener) {
          mqlListeners.delete(listener);
        },
      };
    },
    dispatch(type: string, ev: Event) {
      for (const l of listeners.get(type) ?? []) l(ev);
    },
    setStandalone(val: boolean) {
      isStandalone = val;
      for (const l of mqlListeners) l(new Event("change"));
    },
    mqlListenerCount() {
      return mqlListeners.size;
    },
  };
}

function fakePromptEvent(outcome: "accepted" | "dismissed") {
  let prevented = false;
  let calls = 0;
  const ev = new Event("beforeinstallprompt") as Event & {
    preventDefault(): void;
    prompt(): Promise<void>;
    userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
    readonly prevented: boolean;
    readonly calls: number;
  };
  ev.preventDefault = () => {
    prevented = true;
  };
  ev.prompt = async () => {
    calls += 1;
  };
  ev.userChoice = Promise.resolve({ outcome });
  Object.defineProperty(ev, "prevented", { get: () => prevented });
  Object.defineProperty(ev, "calls", { get: () => calls });
  return ev;
}

test("appInstall: manual fallback when no prompt event fired, standalone hides UI", () => {
  const browser = fakeEnv(false);
  const ctrl = createAppInstallController(browser);
  assert.equal(ctrl.getState(), "manual");

  browser.setStandalone(true);
  assert.equal(ctrl.getState(), "standalone");
  ctrl.dispose();
});

test("appInstall: captures beforeinstallprompt, consumes once, handles dismiss and accept", async () => {
  const browser = fakeEnv(false);
  const ctrl = createAppInstallController(browser);
  const states: string[] = [];
  const unsub = ctrl.subscribe((s) => states.push(s));

  const ev1 = fakePromptEvent("dismissed");
  browser.dispatch("beforeinstallprompt", ev1);
  assert.equal(ev1.prevented, true);
  assert.equal(ctrl.getState(), "available");

  // First call consumes event; second call returns unavailable without replaying.
  assert.equal(await ctrl.prompt(), "dismissed");
  assert.equal(ev1.calls, 1);
  assert.equal(ctrl.getState(), "manual");
  assert.equal(await ctrl.prompt(), "unavailable");
  assert.equal(ev1.calls, 1);

  const ev2 = fakePromptEvent("accepted");
  browser.dispatch("beforeinstallprompt", ev2);
  assert.equal(ctrl.getState(), "available");
  assert.equal(await ctrl.prompt(), "accepted");
  assert.equal(ev2.calls, 1);
  // Accepted prompt alone is not confirmed installation until appinstalled fires.
  assert.equal(ctrl.getState(), "manual");

  browser.dispatch("appinstalled", new Event("appinstalled"));
  assert.equal(ctrl.getState(), "installed");

  unsub();
  ctrl.dispose();
  assert.equal(browser.mqlListenerCount(), 0);
  assert.deepEqual(states, ["manual", "available", "manual", "available", "manual", "installed"]);
});

test("appInstall: detects platform safely for install hints", () => {
  assert.equal(detectInstallPlatform({ userAgentData: { platform: "Windows" } }), "windows");
  assert.equal(detectInstallPlatform({ userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }), "windows");
  assert.equal(detectInstallPlatform({ userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }), "ios");
  assert.equal(detectInstallPlatform({ userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9)" }), "other");
});

test("appInstall: appinstalled transitions state and clears deferred prompt", async () => {
  const browser = fakeEnv(false);
  const ctrl = createAppInstallController(browser);
  const ev = fakePromptEvent("accepted");
  browser.dispatch("beforeinstallprompt", ev);
  assert.equal(ctrl.getState(), "available");

  browser.dispatch("appinstalled", new Event("appinstalled"));
  assert.equal(ctrl.getState(), "installed");
  assert.equal(await ctrl.prompt(), "unavailable");

  // Re-exposes install button if app is uninstalled without reloading the tab.
  const evReinstall = fakePromptEvent("dismissed");
  browser.dispatch("beforeinstallprompt", evReinstall);
  assert.equal(ctrl.getState(), "available");
  ctrl.dispose();
});
