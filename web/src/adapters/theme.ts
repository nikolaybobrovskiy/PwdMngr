import type { KeyValueStorageLike } from "./profile.ts";

/**
 * Per-device Light / Dark / System theme manager.
 * Works instantly offline and before unlock using CSS variables (one CSS file per theme).
 */

export type PaletteId =
  | "ocean"
  | "paper"
  | "peach"
  | "sunset-card"
  | "terminal"
  | "violet-oled";

export type ThemePreference = "system" | "light" | "dark" | PaletteId;
export type ResolvedTheme = "light" | "dark";

export interface ThemeOption {
  readonly id: ThemePreference;
  readonly scheme: "system" | ResolvedTheme;
  readonly labelKey:
    | "themeSystem"
    | "themeLight"
    | "themeDark"
    | "themeOcean"
    | "themePaper"
    | "themePeach"
    | "themeSunsetCard"
    | "themeTerminal"
    | "themeVioletOled";
}

export const THEME_OPTIONS: readonly ThemeOption[] = [
  { id: "system", scheme: "system", labelKey: "themeSystem" },
  { id: "light", scheme: "light", labelKey: "themeLight" },
  { id: "dark", scheme: "dark", labelKey: "themeDark" },
  { id: "ocean", scheme: "light", labelKey: "themeOcean" },
  { id: "paper", scheme: "light", labelKey: "themePaper" },
  { id: "peach", scheme: "light", labelKey: "themePeach" },
  { id: "sunset-card", scheme: "dark", labelKey: "themeSunsetCard" },
  { id: "terminal", scheme: "dark", labelKey: "themeTerminal" },
  { id: "violet-oled", scheme: "dark", labelKey: "themeVioletOled" },
];

const THEME_BY_ID = new Map<string, ThemeOption>(THEME_OPTIONS.map((t) => [t.id, t]));
const THEME_KEY = "pwdmngr:v1:theme";

export function isValidThemePreference(value: string | null | undefined): value is ThemePreference {
  return value != null && THEME_BY_ID.has(value);
}

export function resolveTheme(pref: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  const entry = THEME_BY_ID.get(pref);
  if (entry && entry.scheme !== "system") return entry.scheme;
  return systemPrefersDark ? "dark" : "light";
}

export function getPaletteForPreference(pref: ThemePreference): PaletteId | null {
  if (pref === "system" || pref === "light" || pref === "dark") return null;
  return THEME_BY_ID.has(pref) ? (pref as PaletteId) : null;
}

export function getThemeOption(pref: ThemePreference): ThemeOption {
  return THEME_BY_ID.get(pref) ?? THEME_OPTIONS[0]!;
}

export class ThemeController {
  private readonly storage: KeyValueStorageLike | undefined;
  private persisted = false;
  private readonly getSystemDark: () => boolean;
  private readonly applyDom?: (resolved: ResolvedTheme, palette: PaletteId | null) => void;
  private preference: ThemePreference;

  constructor(opts?: {
    readonly storage?: KeyValueStorageLike;
    readonly getSystemDark?: () => boolean;
    readonly applyDom?: (resolved: ResolvedTheme, palette: PaletteId | null) => void;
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
      ((resolved, palette) => {
        if (typeof document !== "undefined") {
          const root = document.documentElement;
          root.dataset.theme = resolved;
          if (palette) root.dataset.palette = palette;
          else delete root.dataset.palette;
          const surface = getComputedStyle(root).getPropertyValue("--bg").trim();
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
    this.preference = isValidThemePreference(saved) ? saved : "system";
    this.apply();
  }

  getPreference(): ThemePreference {
    return this.preference;
  }

  getPalette(): PaletteId | null {
    return getPaletteForPreference(this.preference);
  }

  isPersisted(): boolean { return this.persisted; }

  getResolvedTheme(): ResolvedTheme {
    return resolveTheme(this.preference, this.getSystemDark());
  }

  setPreference(pref: ThemePreference): ResolvedTheme {
    this.preference = isValidThemePreference(pref) ? pref : "system";
    try { this.storage?.setItem(THEME_KEY, this.preference); this.persisted = !!this.storage; }
    catch { this.persisted = false; }
    return this.apply();
  }

  apply(): ResolvedTheme {
    const resolved = this.getResolvedTheme();
    this.applyDom?.(resolved, this.getPalette());
    return resolved;
  }
}
