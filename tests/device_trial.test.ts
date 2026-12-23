import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyA6Platform, MockDeviceAuthProvider, WebAuthnPrfDeviceAuthProvider } from '../web/src/adapters/deviceAuth.ts';
import { I18nController } from '../web/src/i18n/messages.ts';

import { createTrial, trialAllowed } from '../web/src/adapters/deviceTrial.ts';

const standalone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148';

test('Home Screen without a Safari token is still iOS, never approved by detection alone', () => {
  assert.deepEqual(classifyA6Platform(standalone), { platform: 'ios-safari-pwa', gate2PrfVerified: false });
});

test('a missing PRF hint is not a negative result; a positive hint never approves a browser tab', async (t) => {
  const provider = new WebAuthnPrfDeviceAuthProvider();
  const env = { window: { isSecureContext: true }, navigator: { userAgent: standalone + ' Safari/604.1',
    credentials: { create: assert.fail, get: assert.fail } }, PublicKeyCredential: {
    isUserVerifyingPlatformAuthenticatorAvailable: async () => true,
    getClientCapabilities: async (): Promise<Record<string, boolean>> => ({}),
  } };
  for (const [k,v] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
    t.after(() => { if (old) Object.defineProperty(globalThis, k, old); else Reflect.deleteProperty(globalThis, k); });
  }
  for (const value of [undefined, true, false]) {
    env.PublicKeyCredential.getClientCapabilities = async (): Promise<Record<string, boolean>> =>
      value === undefined ? {} : { 'extension:prf': value };
    const probe = await provider.probeEnvironment();
    assert.equal(probe.verified, false);
    assert.equal(probe.reason, value === false ? 'prf_extension_unavailable' : 'unverified_platform_matrix');
  }
});

test('unverified is not described as an unsupported browser', () => {
  const i18n = new I18nController({getDeviceLang: () => 'ru'});
  assert.match(i18n.t('deviceAuthUnverifiedNote'), /не проверен/);
  i18n.setPreference('en');
  assert.match(i18n.t('deviceAuthUnverifiedNote'), /not been tested/);
});

const stage = 'https://pwdmngr-staging.nikolay-bobrovskiy.workers.dev';

test('Windows Chrome: a missing PRF hint tries only the new credential, with the original input and required verification', async (t: test.TestContext) => {
  const provider = new WebAuthnPrfDeviceAuthProvider();
  const id = Uint8Array.of(9, 8, 7);
  const salt = crypto.getRandomValues(new Uint8Array(32));
  const opts = {accountId: 'fixture', username: 'test', prfSaltB64: btoa(String.fromCharCode(...salt))};
  const output = () => ({results: {first: new ArrayBuffer(32)}});
  let created: unknown = {}, asserted: unknown = {prf: output()};
  let returnedId = id.buffer, creates = 0;
  const calls: CredentialRequestOptions[] = [];
  const ac = new AbortController();
  const env = {window: {isSecureContext: true, location: {hostname: 'localhost'}},
    navigator: {userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0', credentials: {
      async create() {
        creates++;
        if (created instanceof Error) throw created;
        return {rawId: id.buffer, getClientExtensionResults: () => created};
      },
      async get(request: CredentialRequestOptions) {
        calls.push(request);
        if (asserted instanceof Error) throw asserted;
        return {rawId: returnedId, getClientExtensionResults: () => asserted};
      },
    }}};
  for (const [k,v] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, {configurable: true, value: v});
    t.after(() => { if (old) Object.defineProperty(globalThis, k, old); else Reflect.deleteProperty(globalThis, k); });
  }
  const run = () => provider.enroll({...opts, signal: ac.signal});
  assert.equal((await run()).ok, true, 'missing create output should permit a single bound get');
  assert.equal(creates, 1);
  assert.equal(calls.length, 1);
  const req = calls[0].publicKey!;
  assert.equal(req.userVerification, 'required');
  assert.equal(req.rpId, 'localhost');
  assert.equal(calls[0].signal, ac.signal);
  assert.equal(req.allowCredentials?.length, 1);
  assert.deepEqual(new Uint8Array(req.allowCredentials![0].id as ArrayBuffer), id);
  assert.deepEqual((req.extensions as {prf: {eval: {first: Uint8Array}}}).prf.eval.first, salt);
  created = {prf: {enabled: true}};
  assert.equal((await run()).ok, true);
  returnedId = Uint8Array.of(1).buffer;
  assert.equal((await run()).ok, false, 'wrong credential');
  returnedId = id.buffer;
  asserted = {};
  const missing = await run();
  assert.equal(!missing.ok && missing.code, 'prf_missing_output');
  asserted = new DOMException('private data', 'NotAllowedError');
  const denied = await run();
  assert.ok(!denied.ok && !JSON.stringify(denied).includes('private data'));
  assert.equal(calls.length, 5);
  created = {prf: output()};
  assert.equal((await run()).ok, true);
  for (created of [{prf:{enabled:false}}, {prf:{enabled:false,...output()}},
    {prf:{results:{first:new ArrayBuffer(31)}}}, {prf:{results:{first:new ArrayBuffer(33)}}},
    new DOMException('private data','NotAllowedError')]) {
    assert.equal((await run()).ok, false);
  }
  created = {};
  ac.abort();
  assert.equal((await run()).ok, false);
  assert.equal(calls.length, 5, 'no repeat prompt on cancellation, invalid output or explicit refusal');
});
test('only an iPhone Home Screen launch on the test origins can offer actual enrollment', async (t) => {
  const provider = new WebAuthnPrfDeviceAuthProvider();
  let standaloneMedia = false, uv = true;
  const env = {
    window: { isSecureContext: true, location: { origin: stage }, matchMedia: (q: string) =>
      ({ matches: q === '(display-mode: standalone)' && standaloneMedia }) },
    navigator: { userAgent: standalone, standalone: true, credentials: { create: assert.fail, get: assert.fail } },
    PublicKeyCredential: { isUserVerifyingPlatformAuthenticatorAvailable: async () => uv,
      getClientCapabilities: async (): Promise<Record<string, boolean>> => ({ 'extension:prf': true }) },
  };
  for (const [k,v] of Object.entries(env)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, k);
    Object.defineProperty(globalThis, k, { configurable: true, value: v });
    t.after(() => { if (old) Object.defineProperty(globalThis, k, old); else Reflect.deleteProperty(globalThis, k); });
  }
  const probe = () => provider.probeEnvironment();
  assert.equal((await probe()).verified, true, 'verified Home Screen launch');
  assert.equal((await probe()).platform, 'iphone-home-screen');
  for (const ua of [standalone.replace('iPhone;', 'iPad;'), standalone.replace('iPhone;', 'iPod;'),
    standalone.replace('18_3', '17_6'), 'Macintosh Safari/17']) {
    env.navigator.userAgent = ua;
    assert.equal((await probe()).verified, false, ua);
  }
  env.navigator.userAgent = standalone + ' Safari/604.1';
  env.navigator.standalone = false;
  assert.equal((await probe()).verified, false);
  standaloneMedia = true;
  assert.equal((await probe()).verified, true);
  for (const origin of [stage + '.example', 'https://example.com', 'http://localhost.example', 'http://localhost:5000']) {
    env.window.location.origin = origin;
    assert.equal((await probe()).verified, origin === 'http://localhost:5000', origin);
  }
  env.window.location.origin = stage;
  env.PublicKeyCredential.getClientCapabilities = async () => ({});
  assert.equal((await probe()).verified, true, 'allow real PRF attempt when hint is missing');
  env.PublicKeyCredential.getClientCapabilities = async () => ({'extension:prf': false});
  assert.equal((await probe()).verified, false);
  env.PublicKeyCredential.getClientCapabilities = async () => ({'extension:prf': true});
  uv = false;
  assert.equal((await probe()).verified, false);
  uv = true;
  env.window.isSecureContext = false;
  assert.equal((await probe()).verified, false);
});

test('only iOS on the exact staging or local test origin gets the separate probe', () => {
  for (const origin of [stage, 'http://localhost:5000']) assert.ok(trialAllowed(origin, standalone));
  for (const origin of [stage + '.example', 'https://example.com', 'http://localhost.example']) {
    assert.equal(trialAllowed(origin, standalone), false);
  }
  assert.equal(trialAllowed(stage, 'Macintosh Safari/17'), false);
});

function fixture() {
  const provider = new MockDeviceAuthProvider({verified: false});
  const data = new Map<string,string>([['profile','untouched']]);
  const storage = { getItem: (key:string) => data.get(key) ?? null,
    setItem: (key:string,value:string) => { data.set(key, value); }, removeItem: (key:string) => { data.delete(key); } };
  let online = true;
  const boot = (app = true) => createTrial(provider, storage, app, () => online);
  return { provider, data, storage, boot, setOnline: (value:boolean) => { online = value; } };
}
const signal = new AbortController().signal;
test('trial verifies only the original test key after a fresh offline start in the same mode', async () => {
  const f = fixture();
  const first = f.boot();
  assert.equal(await first.run(signal), 'pending');
  const saved = f.data.get('pwdmngr:trial:v1:app')!;
  assert.deepEqual(Object.keys(JSON.parse(saved)).sort(), ['digest', 'id', 'salt']);
  const warm = f.boot();
  f.setOnline(false);
  assert.equal(await first.run(signal), 'pending');
  assert.equal(await warm.run(signal), 'pending');
  assert.equal(f.boot(false).phase(), 'initial');
  const cold = f.boot();
  assert.equal(cold.phase(), 'ready');
  f.provider.cancelNextAuth = true;
  assert.equal(await cold.run(signal), 'cancelled');
  assert.equal(await cold.run(signal), 'passed');
  assert.equal(f.provider.probeResult.verified, false);
  assert.equal(cold.reset(), 'cleared');
  assert.equal(await cold.run(signal, 'ready'), 'initial');
  assert.deepEqual([...f.data.keys()], ['profile']);
});

test('aborted, mismatched and interrupted tests cannot produce success', async () => {
  const f = fixture();
  const ac = new AbortController();
  f.provider.beforeEnrollHook = async () => ac.abort();
  assert.equal(await f.boot().run(ac.signal), 'cancelled');
  assert.equal(f.data.size, 1);
  f.provider.beforeEnrollHook = null;
  assert.equal(await f.boot().run(signal), 'pending');
  f.setOnline(false);
  const cold = f.boot();
  const stored = f.provider.authenticate.bind(f.provider);
  f.provider.authenticate = async () => ({ok:true, prfOutputB64: Buffer.alloc(32, 1).toString('base64')});
  assert.equal(await cold.run(signal), 'mismatch');
  f.provider.authenticate = async opts => { f.setOnline(true); return stored(opts); };
  assert.equal(await cold.run(signal), 'pending');
  f.setOnline(false);
  f.provider.authenticate = async opts => { cold.reset(); return stored(opts); };
  assert.notEqual(await cold.run(signal), 'passed');
  assert.equal(f.data.size, 1);
});

test('damaged or unwritable trial storage never modifies the profile', async () => {
  const f = fixture();
  const key = 'pwdmngr:trial:v1:app';
  f.data.set(key, '{');
  const trial = f.boot();
  assert.equal(trial.phase(), 'storage');
  assert.equal(await trial.run(signal), 'storage');
  assert.equal(trial.reset(), 'cleared');
  f.storage.setItem = () => { throw Error('full'); };
  assert.equal(await trial.run(signal), 'storage');
  assert.deepEqual([...f.data], [['profile','untouched']]);
});
