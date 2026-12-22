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
  private readonly storage: KeyValueStorageLike;
  private readonly getSystemDark: () => boolean;
  private readonly applyDom?: (resolved: ResolvedTheme) => void;
  private preference: ThemePreference;

  constructor(opts?: {
    readonly storage?: KeyValueStorageLike;
    readonly getSystemDark?: () => boolean;
    readonly applyDom?: (resolved: ResolvedTheme) => void;
  }) {
    if (opts?.storage) {
      this.storage = opts.storage;
    } else if (typeof globalThis.localStorage !== "undefined") {
      this.storage = globalThis.localStorage;
    } else {
      const mem = new Map<string, string>();
      this.storage = {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => {
          mem.set(k, v);
        },
        removeItem: (k) => {
          mem.delete(k);
        },
      };
    }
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

    const saved = this.storage.getItem(THEME_KEY);
    this.preference = saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
    this.apply();
  }

  getPreference(): ThemePreference {
    return this.preference;
  }

  getResolvedTheme(): ResolvedTheme {
    return resolveTheme(this.preference, this.getSystemDark());
  }

  setPreference(pref: ThemePreference): ResolvedTheme {
    this.preference = pref;
    this.storage.setItem(THEME_KEY, pref);
    return this.apply();
  }

  apply(): ResolvedTheme {
    const resolved = this.getResolvedTheme();
    this.applyDom?.(resolved);
    return resolved;
  }
}
