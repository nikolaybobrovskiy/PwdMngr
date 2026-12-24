// The document identifies the running build. The controlling worker can be newer.
const buildPattern = /^[a-f0-9]{12}$/;
export function runningVersion(): string {
  const version = typeof document === "undefined" ? undefined
    : document.querySelector<HTMLMetaElement>('meta[name="pwdmngr-build"]')?.content;
  return version && buildPattern.test(version) ? version : "dev";
}

let registration: Promise<ServiceWorkerRegistration | null> | undefined;
let ocrPrecacheBound = false;
function requestOcrPrecache(reg: ServiceWorkerRegistration | null): void {
  const sw = reg?.active;
  if (!sw) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  try {
    sw.postMessage({ type: "precache-ocr" });
  } catch {
    // Non-blocking background hint only.
  }
}
export async function registerAppWorker(): Promise<ServiceWorkerRegistration | null> {
  try {
    if (typeof navigator === "undefined" || !navigator.serviceWorker || runningVersion() === "dev") return null;
    registration ??= navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" });
    const reg = await registration;
    if (!ocrPrecacheBound) {
      ocrPrecacheBound = true;
      void navigator.serviceWorker.ready.then(requestOcrPrecache).catch(() => {});
      navigator.serviceWorker.addEventListener("controllerchange", () => requestOcrPrecache(reg));
      if (typeof window !== "undefined") {
        window.addEventListener("online", () => requestOcrPrecache(reg));
      }
    }
    return reg;
  } catch {
    registration = undefined;
    return null;
  }
}

export type ReadyUpdate = {
  state: "ready";
  worker: ServiceWorker;
  build: string;
  registration: ServiceWorkerRegistration;
};
export type UpdateResult = ReadyUpdate | { state: "current" | "failed" };

export function isUpdateCandidateValid(candidate: ReadyUpdate | null | undefined): boolean {
  if (!candidate) return false;
  const { registration: reg, worker } = candidate;
  return (reg.waiting ?? reg.active) === worker && !reg.installing;
}

function bounded<T>(operation: Promise<T>, ms = 15000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("update_timeout")), ms);
    operation.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

async function getBuild(worker: ServiceWorker): Promise<string> {
  const channel = new MessageChannel();
  try {
    const response = new Promise<string>((resolve, reject) => {
      channel.port1.onmessage = ({ data }) => {
        if (typeof data === "string" && buildPattern.test(data)) resolve(data);
        else reject(new Error("unrecognized_build"));
      };
      worker.postMessage({ type: "build" }, [channel.port2]);
    });
    return await bounded(response, 3000);
  } finally {
    channel.port1.close();
    channel.port2.close();
  }
}

async function waitFor(target: EventTarget, name: string, done: () => boolean): Promise<void> {
  let handle: () => void = () => {};
  try {
    await bounded(new Promise<void>(resolve => {
      handle = () => { if (done()) resolve(); };
      target.addEventListener(name, handle);
      handle();
    }));
  } finally { target.removeEventListener(name, handle); }
}

export async function inspectUpdate(
  reg: ServiceWorkerRegistration | null,
  running = runningVersion(),
): Promise<ReadyUpdate | null> {
  if (!reg || !buildPattern.test(running) || reg.installing) return null;
  try {
    const worker = reg.waiting ?? reg.active;
    if (!worker) return null;
    const build = await getBuild(worker);
    if ((reg.waiting ?? reg.active) !== worker || reg.installing) return null;
    if (build === running) return null;
    return { state: "ready", worker, build, registration: reg };
  } catch {
    return null;
  }
}

export async function checkUpdate(reg: ServiceWorkerRegistration | null, running = runningVersion()): Promise<UpdateResult> {
  if (!reg || !buildPattern.test(running)) return { state: "failed" };
  try {
    await bounded(reg.update());
    const incoming = reg.installing;
    if (incoming) {
      await waitFor(incoming, "statechange", () => incoming.state !== "installing");
      if (incoming.state === "redundant") return { state: "failed" };
    }
    const worker = reg.waiting ?? reg.active;
    if (!worker || (incoming && incoming !== worker)) return { state: "failed" };
    const build = await getBuild(worker);
    if ((reg.waiting ?? reg.active) !== worker || reg.installing) return { state: "failed" };
    if (build === running) return { state: "current" };
    return { state: "ready", worker, build, registration: reg };
  } catch { return { state: "failed" }; }
}

export async function installUpdate(
  candidate: ReadyUpdate, browser: ServiceWorkerContainer, beforeRestart: () => Promise<boolean>,
): Promise<boolean> {
  const { registration: reg, worker, build } = candidate;
  const selected = () => (reg.waiting ?? reg.active) === worker && !reg.installing;
  try {
    if (!selected() || !await beforeRestart() || !selected()) return false;
    if (reg.waiting === worker) worker.postMessage({ type: "activate-build", build });
    await waitFor(browser, "controllerchange", () => browser.controller === worker);
    return await getBuild(worker) === build && reg.active === worker && browser.controller === worker;
  } catch { return false; }
}

export interface UpdateWatcher {
  getReady(): ReadyUpdate | null;
  subscribe(listener: (ready: ReadyUpdate | null) => void): () => void;
  checkNow(opts?: { readonly force?: boolean }): Promise<ReadyUpdate | null>;
  reportResult(result: UpdateResult): void;
  dispose(): void;
}

export interface UpdateWatcherOptions {
  readonly getRegistration?: () => Promise<ServiceWorkerRegistration | null>;
  readonly getRunningVersion?: () => string;
  readonly getServiceWorkerContainer?: () => EventTarget | null;
  readonly isOnline?: () => boolean;
  readonly isVisible?: () => boolean;
  readonly onOnline?: (cb: () => void) => () => void;
  readonly onOffline?: (cb: () => void) => () => void;
  readonly onVisibilityChange?: (cb: () => void) => () => void;
  readonly minIntervalMs?: number;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
  readonly setIntervalFn?: (cb: () => void, ms: number) => ReturnType<typeof setInterval>;
  readonly clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

export function createUpdateWatcher(opts: UpdateWatcherOptions = {}): UpdateWatcher {
  const getRegistration = opts.getRegistration ?? registerAppWorker;
  const getRunning = opts.getRunningVersion ?? runningVersion;
  const getContainer = opts.getServiceWorkerContainer ?? (() => (
    typeof navigator !== "undefined" && navigator.serviceWorker ? navigator.serviceWorker : null
  ));
  const isOnline = opts.isOnline ?? (() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  const isVisible = opts.isVisible ?? (() => (typeof document === "undefined" ? true : document.visibilityState === "visible"));
  const minIntervalMs = opts.minIntervalMs ?? 60_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 30 * 60_000;
  const now = opts.now ?? (() => Date.now());
  const setIntervalFn = opts.setIntervalFn ?? ((cb, ms) => setInterval(cb, ms));
  const clearIntervalFn = opts.clearIntervalFn ?? ((id) => clearInterval(id));

  let disposed = false;
  let ready: ReadyUpdate | null = null;
  let lastCheckAt = 0;
  let sawOffline = !isOnline();
  let inspectSeq = 0;
  let inFlight: Promise<ReadyUpdate | null> | null = null;
  let boundReg: ServiceWorkerRegistration | null = null;
  let boundInstalling: ServiceWorker | null = null;
  let installingHandler: (() => void) | null = null;
  const listeners = new Set<(ready: ReadyUpdate | null) => void>();
  const cleanups: Array<() => void> = [];

  const publish = (next: ReadyUpdate | null) => {
    if (disposed) return;
    if (ready?.build === next?.build && ready?.worker === next?.worker && ready?.registration === next?.registration) {
      return;
    }
    ready = next;
    for (const listener of [...listeners]) listener(ready);
  };

  const unbindInstalling = () => {
    if (boundInstalling && installingHandler) {
      boundInstalling.removeEventListener("statechange", installingHandler);
    }
    boundInstalling = null;
    installingHandler = null;
  };

  const inspectAndPublish = async (reg: ServiceWorkerRegistration | null): Promise<ReadyUpdate | null> => {
    const seq = ++inspectSeq;
    const running = getRunning();
    if (!reg || !buildPattern.test(running)) {
      if (!disposed && seq === inspectSeq) publish(null);
      return ready;
    }
    if (reg.installing) {
      bindInstalling(reg, reg.installing);
      return ready;
    }
    const found = await inspectUpdate(reg, running);
    if (!disposed && seq === inspectSeq) publish(found);
    return ready;
  };

  const bindInstalling = (reg: ServiceWorkerRegistration, worker: ServiceWorker | null) => {
    if (!worker || worker === boundInstalling) return;
    unbindInstalling();
    boundInstalling = worker;
    installingHandler = () => {
      if (disposed || worker.state === "installing") return;
      unbindInstalling();
      void inspectAndPublish(reg);
    };
    worker.addEventListener("statechange", installingHandler);
    if (worker.state !== "installing") installingHandler();
  };

  const onUpdateFound = () => {
    if (disposed || !boundReg) return;
    if (boundReg.installing) bindInstalling(boundReg, boundReg.installing);
    else void inspectAndPublish(boundReg);
  };

  const bindRegistration = (reg: ServiceWorkerRegistration | null) => {
    if (disposed || !reg || reg === boundReg) return;
    if (boundReg) boundReg.removeEventListener("updatefound", onUpdateFound);
    unbindInstalling();
    boundReg = reg;
    boundReg.addEventListener("updatefound", onUpdateFound);
    if (boundReg.installing) bindInstalling(boundReg, boundReg.installing);
  };

  const checkNow = (checkOpts?: { readonly force?: boolean }): Promise<ReadyUpdate | null> => {
    if (disposed || !buildPattern.test(getRunning())) return Promise.resolve(null);
    if (inFlight) return inFlight;
    const run = (async () => {
      let reg: ServiceWorkerRegistration | null = boundReg;
      try {
        reg = await getRegistration();
      } catch {
        reg = boundReg;
      }
      if (disposed) return null;
      bindRegistration(reg);
      if (!reg) return ready;

      const force = checkOpts?.force === true;
      const elapsed = lastCheckAt > 0 ? now() - lastCheckAt : Infinity;
      const shouldFetch = isOnline() && (force || elapsed >= minIntervalMs);
      if (shouldFetch) {
        try {
          await bounded(reg.update());
          if (disposed) return null;
          lastCheckAt = now();
          const incoming = reg.installing;
          if (incoming) {
            bindInstalling(reg, incoming);
            await waitFor(incoming, "statechange", () => incoming.state !== "installing");
          }
        } catch {
          // Background checks fail silently; keep any already-waiting candidate valid.
        }
      }
      if (disposed) return null;
      return await inspectAndPublish(reg);
    })().finally(() => {
      if (inFlight === run) inFlight = null;
    });
    inFlight = run;
    return run;
  };

  const subscribeWindowEvent = (
    override: ((cb: () => void) => () => void) | undefined,
    target: EventTarget | null | undefined,
    eventName: string,
    cb: () => void,
  ) => {
    if (override) {
      cleanups.push(override(cb));
    } else if (target) {
      target.addEventListener(eventName, cb);
      cleanups.push(() => target.removeEventListener(eventName, cb));
    }
  };

  if (buildPattern.test(getRunning())) {
    const container = getContainer();
    if (container) {
      const onControllerChange = () => {
        if (disposed || !boundReg) return;
        void inspectAndPublish(boundReg);
      };
      container.addEventListener("controllerchange", onControllerChange);
      cleanups.push(() => container.removeEventListener("controllerchange", onControllerChange));
    }
    subscribeWindowEvent(
      opts.onVisibilityChange,
      typeof document !== "undefined" ? document : null,
      "visibilitychange",
      () => {
        if (disposed || !isVisible()) return;
        void checkNow();
      },
    );
    subscribeWindowEvent(
      opts.onOffline,
      typeof window !== "undefined" ? window : null,
      "offline",
      () => { sawOffline = true; },
    );
    subscribeWindowEvent(
      opts.onOnline,
      typeof window !== "undefined" ? window : null,
      "online",
      () => {
        if (disposed) return;
        const reconnect = sawOffline || lastCheckAt === 0;
        sawOffline = false;
        void checkNow({ force: reconnect });
      },
    );
    if (pollIntervalMs > 0) {
      const timer = setIntervalFn(() => {
        if (disposed || !isVisible() || !isOnline()) return;
        void checkNow();
      }, pollIntervalMs);
      cleanups.push(() => clearIntervalFn(timer));
    }
    if (isVisible()) void checkNow();
    else {
      // Even if opened hidden, inspect any already-waiting worker without network traffic.
      void getRegistration().then((reg) => {
        if (disposed) return;
        bindRegistration(reg);
        return inspectAndPublish(reg);
      }).catch(() => undefined);
    }
  }

  return {
    getReady: () => ready,
    subscribe(listener) {
      listeners.add(listener);
      listener(ready);
      return () => { listeners.delete(listener); };
    },
    checkNow,
    reportResult(result) {
      if (disposed) return;
      inspectSeq++;
      if (result.state === "ready") {
        bindRegistration(result.registration);
        lastCheckAt = now();
        publish(result);
      } else if (result.state === "current") {
        lastCheckAt = now();
        publish(null);
      } else if (ready && !isUpdateCandidateValid(ready)) {
        publish(null);
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unbindInstalling();
      if (boundReg) {
        boundReg.removeEventListener("updatefound", onUpdateFound);
        boundReg = null;
      }
      for (const cleanup of cleanups) cleanup();
      cleanups.length = 0;
      listeners.clear();
    },
  };
}
