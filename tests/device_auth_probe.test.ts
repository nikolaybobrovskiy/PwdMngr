import test from "node:test";
import assert from "node:assert/strict";
import { classifyA6Platform, WebAuthnPrfDeviceAuthProvider } from "../web/src/adapters/deviceAuth.ts";
import { I18nController } from "../web/src/i18n/messages.ts";
import { clearLegacyTrialStorage, deviceNotice } from "../web/src/ui/deviceEnrollment.ts";

const iphoneUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";
const iphoneStandaloneUa = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
const ipadUa = "Mozilla/5.0 (iPad; CPU OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1";

test("platform classification labels environments without blocking by UA or origin", () => {
  assert.deepEqual(classifyA6Platform(iphoneUa, { standalone: false }), { platform: "iphone-safari", gate2PrfVerified: true });
  assert.deepEqual(classifyA6Platform(iphoneStandaloneUa, { standalone: true }), { platform: "iphone-home-screen", gate2PrfVerified: true });
  assert.deepEqual(classifyA6Platform(ipadUa, { standalone: false }), { platform: "ipad-safari", gate2PrfVerified: true });
  assert.deepEqual(classifyA6Platform("Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15"), { platform: "macos-safari", gate2PrfVerified: true });
  assert.deepEqual(classifyA6Platform("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0"), { platform: "windows-chrome", gate2PrfVerified: true });
  assert.deepEqual(classifyA6Platform("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0"), { platform: "firefox", gate2PrfVerified: true });
});

test("probeEnvironment relies on browser WebAuthn capabilities across tabs, standalone apps, and any HTTPS origin", async (t) => {
  const provider = new WebAuthnPrfDeviceAuthProvider();
  let standaloneMedia = false;
  let uv = true;
  const env = {
    window: {
      isSecureContext: true,
      location: { origin: "https://vault.example.com" },
      matchMedia: (q: string) => ({ matches: q === "(display-mode: standalone)" && standaloneMedia }),
    },
    navigator: {
      userAgent: iphoneUa,
      standalone: false,
      credentials: { create: assert.fail, get: assert.fail },
    },
    PublicKeyCredential: {
      isUserVerifyingPlatformAuthenticatorAvailable: async () => uv,
      getClientCapabilities: async (): Promise<Record<string, boolean>> => ({ "extension:prf": true }),
    },
  };
  for (const [k, v] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else Reflect.deleteProperty(globalThis, k);
    });
  }

  const probe = () => provider.probeEnvironment();

  // iPhone browser tab on an arbitrary HTTPS origin is directly allowed
  const tabProbe = await probe();
  assert.equal(tabProbe.verified, true);
  assert.equal(tabProbe.platform, "iphone-safari");
  assert.equal(tabProbe.reason, "verified_webauthn_prf");

  // Missing PRF capability hint permits a real enrollment attempt; explicit false blocks it
  env.PublicKeyCredential.getClientCapabilities = async () => ({});
  assert.equal((await probe()).verified, true);
  env.PublicKeyCredential.getClientCapabilities = async () => ({ "extension:prf": false });
  const noPrf = await probe();
  assert.equal(noPrf.verified, false);
  assert.equal(noPrf.reason, "prf_extension_unavailable");
  env.PublicKeyCredential.getClientCapabilities = async () => ({ "extension:prf": true });

  // Home Screen app, iPad, older iOS, macOS Safari, and Firefox are all allowed when capabilities pass
  standaloneMedia = true;
  assert.equal((await probe()).platform, "iphone-home-screen");
  assert.equal((await probe()).verified, true);
  standaloneMedia = false;

  for (const ua of [
    ipadUa,
    iphoneUa.replace("18_3", "17_6"),
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15",
    "Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0",
  ]) {
    env.navigator.userAgent = ua;
    assert.equal((await probe()).verified, true, ua);
  }

  // Real capability failures still fail closed
  uv = false;
  assert.equal((await probe()).verified, false);
  assert.equal((await probe()).reason, "no_platform_authenticator");
  uv = true;

  env.window.isSecureContext = false;
  assert.equal((await probe()).verified, false);
  assert.equal((await probe()).reason, "insecure_context");
});

test("deviceNotice maps probe states cleanly in RU and EN without trial wording", () => {
  const i18n = new I18nController({ getDeviceLang: () => "ru" });
  for (const reason of ["probing", "insecure_context", "webauthn_unavailable", "no_platform_authenticator", "prf_extension_unavailable", "other"]) {
    const ru = i18n.t(deviceNotice(reason));
    assert.ok(ru.length > 0);
    assert.doesNotMatch(ru, /PwdMngr Test|авиарежим|не проверен/i);
  }
  i18n.setPreference("en");
  for (const reason of ["probing", "insecure_context", "webauthn_unavailable", "no_platform_authenticator", "prf_extension_unavailable", "other"]) {
    const en = i18n.t(deviceNotice(reason));
    assert.ok(en.length > 0);
    assert.doesNotMatch(en, /PwdMngr Test|Airplane Mode|not been tested/i);
  }
});

test("clearLegacyTrialStorage removes only obsolete trial keys and tolerates storage errors", () => {
  const data = new Map<string, string>([
    ["pwdmngr:v1:active-profile", "keep"],
    ["pwdmngr:trial:v1:app", "old-app"],
    ["pwdmngr:trial:v1:tab", "old-tab"],
  ]);
  clearLegacyTrialStorage({ removeItem: (k) => { data.delete(k); } });
  assert.deepEqual([...data], [["pwdmngr:v1:active-profile", "keep"]]);
  assert.doesNotThrow(() => clearLegacyTrialStorage({ removeItem: () => { throw new Error("blocked"); } }));
});

test("Windows Chrome: a missing PRF hint tries only the new credential, with the original input and required verification", async (t: test.TestContext) => {
  const provider = new WebAuthnPrfDeviceAuthProvider();
  const id = Uint8Array.of(9, 8, 7);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const opts = { accountId: "fixture", username: "test", prfSaltB64: btoa(String.fromCharCode(...salt)) };
  const output = () => ({ results: { first: new ArrayBuffer(32) } });
  let created: unknown = {};
  let asserted: unknown = { prf: output() };
  let returnedId = id.buffer;
  let creates = 0;
  const calls: CredentialRequestOptions[] = [];
  const ac = new AbortController();
  const env = {
    window: { isSecureContext: true, location: { hostname: "localhost" } },
    navigator: {
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0",
      credentials: {
        async create() {
          creates++;
          if (created instanceof Error) throw created;
          return { rawId: id.buffer, getClientExtensionResults: () => created };
        },
        async get(request: CredentialRequestOptions) {
          calls.push(request);
          if (asserted instanceof Error) throw asserted;
          return { rawId: returnedId, getClientExtensionResults: () => asserted };
        },
      },
    },
  };
  for (const [k, v] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, k, old);
      else Reflect.deleteProperty(globalThis, k);
    });
  }
  const run = () => provider.enroll({ ...opts, signal: ac.signal });
  assert.equal((await run()).ok, true, "missing create output should permit a single bound get");
  assert.equal(creates, 1);
  assert.equal(calls.length, 1);
  const req = calls[0].publicKey!;
  assert.equal(req.userVerification, "required");
  assert.equal(req.rpId, "localhost");
  assert.equal(calls[0].signal, ac.signal);
  assert.equal(req.allowCredentials?.length, 1);
  assert.deepEqual(new Uint8Array(req.allowCredentials![0].id as ArrayBuffer), id);
  assert.deepEqual((req.extensions as { prf: { eval: { first: Uint8Array } } }).prf.eval.first, salt);
  created = { prf: { enabled: true } };
  assert.equal((await run()).ok, true);
  returnedId = Uint8Array.of(1).buffer;
  assert.equal((await run()).ok, false, "wrong credential");
  returnedId = id.buffer;
  asserted = {};
  const missing = await run();
  assert.equal(!missing.ok && missing.code, "prf_missing_output");
  asserted = new DOMException("private data", "NotAllowedError");
  const denied = await run();
  assert.ok(!denied.ok && !JSON.stringify(denied).includes("private data"));
  assert.equal(calls.length, 5);
  created = { prf: output() };
  assert.equal((await run()).ok, true);
  for (created of [
    { prf: { enabled: false } },
    { prf: { enabled: false, ...output() } },
    { prf: { results: { first: new ArrayBuffer(31) } } },
    { prf: { results: { first: new ArrayBuffer(33) } } },
    new DOMException("private data", "NotAllowedError"),
  ]) {
    assert.equal((await run()).ok, false);
  }
  created = {};
  ac.abort();
  assert.equal((await run()).ok, false);
  assert.equal(calls.length, 5, "no repeat prompt on cancellation, invalid output or explicit refusal");
});
