/**
 * Lightweight, zero-dependency PWA install helper for Windows/desktop browsers.
 * Captures `beforeinstallprompt` early at startup (before async vault init),
 * exposes reactive install state, consumes the prompt strictly once per event,
 * and hides itself when already running in a standalone app window.
 */

export interface BeforeInstallPromptEventLike extends Event {
  prompt(): Promise<void>;
  readonly userChoice?: Promise<{ readonly outcome: "accepted" | "dismissed" }>;
}

export type AppInstallState = "standalone" | "available" | "installed" | "manual";

export type InstallPlatform = "windows" | "ios" | "other";

export function detectInstallPlatform(nav?: {
  readonly userAgentData?: { readonly platform?: string };
  readonly userAgent?: string;
}): InstallPlatform {
  const platform = (nav?.userAgentData?.platform ?? "").toLowerCase();
  const ua = (nav?.userAgent ?? "").toLowerCase();
  if (platform === "windows" || ua.includes("windows")) return "windows";
  if (platform === "ios" || /iphone|ipad|ipod/.test(ua)) return "ios";
  return "other";
}

export interface AppInstallEnv {
  readonly addEventListener: (type: string, listener: EventListener) => void;
  readonly removeEventListener?: (type: string, listener: EventListener) => void;
  readonly matchMedia?: (query: string) => {
    readonly matches: boolean;
    addEventListener?: (type: string, listener: EventListener) => void;
    removeEventListener?: (type: string, listener: EventListener) => void;
  };
  readonly navigator?: {
    readonly standalone?: boolean;
    readonly userAgentData?: { readonly platform?: string };
    readonly userAgent?: string;
  };
}

export interface AppInstallController {
  getState(): AppInstallState;
  prompt(): Promise<"accepted" | "dismissed" | "unavailable">;
  subscribe(listener: (state: AppInstallState) => void): () => void;
  dispose(): void;
}

export function createAppInstallController(env: AppInstallEnv): AppInstallController {
  let deferred: BeforeInstallPromptEventLike | null = null;
  let installed = false;
  let disposed = false;
  const listeners = new Set<(state: AppInstallState) => void>();

  const mql = env.matchMedia?.("(display-mode: standalone)");
  const isStandalone = () => Boolean(mql?.matches || env.navigator?.standalone === true);

  const getState = (): AppInstallState => {
    if (isStandalone()) return "standalone";
    if (installed) return "installed";
    if (deferred) return "available";
    return "manual";
  };

  const notify = () => {
    const st = getState();
    for (const l of listeners) l(st);
  };

  const onBeforeInstall = (ev: Event) => {
    ev.preventDefault();
    installed = false;
    deferred = ev as BeforeInstallPromptEventLike;
    notify();
  };

  const onAppInstalled = () => {
    deferred = null;
    installed = true;
    notify();
  };

  const onDisplayModeChange = () => notify();

  env.addEventListener("beforeinstallprompt", onBeforeInstall);
  env.addEventListener("appinstalled", onAppInstalled);
  mql?.addEventListener?.("change", onDisplayModeChange);

  return {
    getState,
    async prompt() {
      const ev = deferred;
      if (!ev || isStandalone()) return "unavailable";
      // Single-use: discard before awaiting so double clicks cannot replay it.
      deferred = null;
      notify();
      try {
        await ev.prompt();
        const choice = ev.userChoice ? await ev.userChoice : undefined;
        return choice?.outcome === "accepted" ? "accepted" : "dismissed";
      } catch {
        return "dismissed";
      }
    },
    subscribe(listener) {
      if (disposed) return () => {};
      listeners.add(listener);
      listener(getState());
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      deferred = null;
      listeners.clear();
      env.removeEventListener?.("beforeinstallprompt", onBeforeInstall);
      env.removeEventListener?.("appinstalled", onAppInstalled);
      mql?.removeEventListener?.("change", onDisplayModeChange);
    },
  };
}

let sharedController: AppInstallController | null = null;

/** Call once early in app startup so `beforeinstallprompt` is never missed. */
export function getAppInstallController(): AppInstallController | null {
  if (typeof window === "undefined") return null;
  if (!sharedController) {
    sharedController = createAppInstallController({
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
      matchMedia: typeof window.matchMedia === "function" ? window.matchMedia.bind(window) : undefined,
      navigator: typeof navigator !== "undefined" ? (navigator as { readonly standalone?: boolean }) : undefined,
    });
  }
  return sharedController;
}
