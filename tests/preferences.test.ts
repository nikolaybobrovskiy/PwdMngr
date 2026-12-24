import test from "node:test";
import assert from "node:assert/strict";
import { I18nController } from "../web/src/i18n/messages.ts";
import { THEME_OPTIONS, ThemeController, type PaletteId } from "../web/src/adapters/theme.ts";

test("blocked storage keeps choices active in this session and reports persistence", () => {
  const storage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); }, removeItem: () => {} };
  let applied = "";
  const language = new I18nController({ storage, getDeviceLang: () => "en" });
  const theme = new ThemeController({ storage, getSystemDark: () => false, applyDom: value => { applied = value; } });
  assert.equal(language.isPersisted(), false);
  assert.equal(theme.isPersisted(), false);
  assert.equal(language.setPreference("ru"), "ru");
  assert.equal(theme.setPreference("dark"), "dark");
  assert.equal(applied, "dark");
  assert.equal(language.getPreference(), "ru");
  assert.equal(theme.getPreference(), "dark");
  assert.equal(language.isPersisted(), false);
  assert.equal(theme.isPersisted(), false);
});

test("worker errors are localized and unknown input is never echoed", () => {
  for (const locale of ["ru", "en"] as const) {
    const language = new I18nController({ getDeviceLang: () => locale });
    for (const code of ["vault_locked", "offline", "fresh_auth_required", "backup_password_required", "loss_warning_required", "password_change_unknown_locked", "unlock_blocked_by_mode", "invalid_current_password"]) {
      assert.notEqual(language.translateError(code), language.translateError("unknown"), `${locale}: ${code}`);
      assert.equal(language.translateError(code.toUpperCase()), language.translateError(code));
    }
    assert.equal(language.translateError("synthetic-secret-123"), language.translateError("unknown"));
  }
});

test("preference matrix survives system changes and reconstruction", () => {
  for (const lp of ["system", "ru", "en"] as const) for (const tp of ["system", "light", "dark"] as const)
    for (const initialLang of ["ru-RU", "en-US", "fr-FR"]) for (const initialDark of [false, true]) {
      const map = new Map<string, string>();
      const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
      let lang = initialLang, dark = initialDark, applied = "";
      const createLanguage = () => new I18nController({ storage, getDeviceLang: () => lang });
      const createTheme = () => new ThemeController({ storage, getSystemDark: () => dark, applyDom: v => { applied = v; } });
      let language = createLanguage(), theme = createTheme();
      language.setPreference(lp); theme.setPreference(tp);
      assert.equal(language.getPreference(), lp); assert.equal(theme.getPreference(), tp);
      assert.equal(language.isPersisted(), true); assert.equal(theme.isPersisted(), true);
      const check = () => {
        assert.equal(language.apply(), lp === "system" ? (lang.startsWith("ru") ? "ru" : "en") : lp);
        assert.equal(language.getLocale(), language.apply());
        assert.equal(theme.apply(), tp === "system" ? (dark ? "dark" : "light") : tp);
        assert.equal(theme.getResolvedTheme(), applied);
        assert.equal(language.getPreference(), lp); assert.equal(theme.getPreference(), tp);
      };
      check(); lang = initialLang === "ru-RU" ? "en-US" : "ru-RU"; dark = !initialDark; check();
      language = createLanguage(); theme = createTheme(); check();
      const fresh = new I18nController({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, getDeviceLang: () => lang });
      assert.equal(fresh.getPreference(), "system");
      const freshTheme = new ThemeController({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} }, getSystemDark: () => dark, applyDom: () => {} });
      assert.equal(freshTheme.getPreference(), "system");
    }
});

test("throwing global storage getter is safe and write recovery is reported", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get: () => { throw new Error("blocked"); } });
    const language = new I18nController({ getDeviceLang: () => "en" });
    const theme = new ThemeController({ getSystemDark: () => false, applyDom: () => {} });
    assert.equal(language.setPreference("ru"), "ru"); assert.equal(language.isPersisted(), false);
    assert.equal(theme.setPreference("dark"), "dark"); assert.equal(theme.isPersisted(), false);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
  }
  let blocked = true;
  const storage = { getItem: () => null, setItem: () => { if (blocked) throw new Error("blocked"); }, removeItem: () => {} };
  const language = new I18nController({ storage }), theme = new ThemeController({ storage, applyDom: () => {} });
  language.setPreference("ru"); theme.setPreference("dark");
  assert.equal(language.isPersisted(), false); assert.equal(theme.isPersisted(), false);
  blocked = false; language.setPreference("en"); theme.setPreference("light");
  assert.equal(language.isPersisted(), true); assert.equal(theme.isPersisted(), true);
});

test("CalCalc palettes persist, resolve fixed scheme, survive OS change, and reject invalid ids", () => {
  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); }, removeItem: (k: string) => { map.delete(k); } };
  let osDark = false;
  let lastResolved = "";
  let lastPalette: PaletteId | null = null;
  const make = () => new ThemeController({
    storage,
    getSystemDark: () => osDark,
    applyDom: (resolved, palette) => { lastResolved = resolved; lastPalette = palette; },
  });

  const ctrl = make();
  assert.equal(THEME_OPTIONS.length, 9);
  for (const opt of THEME_OPTIONS) {
    if (opt.scheme === "system") continue;
    ctrl.setPreference(opt.id);
    assert.equal(ctrl.getPreference(), opt.id);
    assert.equal(ctrl.getResolvedTheme(), opt.scheme);
    assert.equal(lastResolved, opt.scheme);
    const expectedPalette = opt.id === "light" || opt.id === "dark" ? null : opt.id;
    assert.equal(ctrl.getPalette(), expectedPalette);
    assert.equal(lastPalette, expectedPalette);
    // Flip OS preference: explicit palette and scheme stay fixed.
    osDark = !osDark;
    assert.equal(ctrl.apply(), opt.scheme);
    assert.equal(lastPalette, expectedPalette);
    // Reconstruct from storage: choice persists.
    const reloaded = make();
    assert.equal(reloaded.getPreference(), opt.id);
    assert.equal(reloaded.getPalette(), expectedPalette);
  }

  // Unknown stored theme falls back cleanly to system.
  map.set("pwdmngr:v1:theme", "nonexistent-palette");
  osDark = true;
  const fallback = make();
  assert.equal(fallback.getPreference(), "system");
  assert.equal(fallback.getResolvedTheme(), "dark");
  assert.equal(fallback.getPalette(), null);
});
