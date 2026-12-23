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

type Ready = {
  state: "ready";
  worker: ServiceWorker;
  build: string;
  registration: ServiceWorkerRegistration;
};
export type UpdateResult = Ready | { state: "current" | "failed" };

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
  candidate: Ready, browser: ServiceWorkerContainer, beforeRestart: () => Promise<boolean>,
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
