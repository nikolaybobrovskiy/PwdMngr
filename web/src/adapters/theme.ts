import type { KeyValueStorageLike } from "./profile.ts";

/**
 * Per-device Light / Dark / System theme manager.
 * Works instantly offline and before unlock using CSS variables (one CSS file per theme).
 */

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const THEME_KEY = "pwdmngr:v1:theme";

export function resolveTheme(pref: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (pref === "light" || pref === "dark") return pref;
  return systemPrefersDark ? "dark" : "light";
}

export class ThemeController {
  private readonly storage: KeyValueStorageLike | undefined;
  private persisted = false;
  private readonly getSystemDark: () => boolean;
  private readonly applyDom?: (resolved: ResolvedTheme) => void;
  private preference: ThemePreference;

  constructor(opts?: {
    readonly storage?: KeyValueStorageLike;
    readonly getSystemDark?: () => boolean;
    readonly applyDom?: (resolved: ResolvedTheme) => void;
  }) {
    try { this.storage = opts?.storage ?? globalThis.localStorage; } catch { this.storage = undefined; }
    this.getSystemDark =
      opts?.getSystemDark ??
      (() =>
        typeof globalThis.matchMedia === "function"
          ? globalThis.matchMedia("(prefers-color-scheme: dark)").matches
          : false);
    this.applyDom =
      opts?.applyDom ??
      ((resolved) => {
        if (typeof document !== "undefined") {
          document.documentElement.dataset.theme = resolved;
          const surface = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim();
          if (surface) {
            for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
              meta.content = surface;
            }
          }
        }
      });

    let saved: string | null = null;
    try {
      if (this.storage) { saved = this.storage.getItem(THEME_KEY); this.persisted = true; }
    } catch { this.persisted = false; }
    this.preference = saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
    this.apply();
  }

  getPreference(): ThemePreference {
    return this.preference;
  }

  isPersisted(): boolean { return this.persisted; }

  getResolvedTheme(): ResolvedTheme {
    return resolveTheme(this.preference, this.getSystemDark());
  }

  setPreference(pref: ThemePreference): ResolvedTheme {
    this.preference = pref;
    try { this.storage?.setItem(THEME_KEY, pref); this.persisted = !!this.storage; }
    catch { this.persisted = false; }
    return this.apply();
  }

  apply(): ResolvedTheme {
    const resolved = this.getResolvedTheme();
    this.applyDom?.(resolved);
    return resolved;
  }
}
