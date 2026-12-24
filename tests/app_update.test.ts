import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkUpdate,
  createUpdateWatcher,
  inspectUpdate,
  installUpdate,
  isUpdateCandidateValid,
  runningVersion,
  type ReadyUpdate,
} from '../web/src/adapters/appUpdate.ts';

const initial = '111111111111', next = '222222222222';
function fixture() {
  const calls: string[] = [];
  const browser = new EventTarget() as any;
  const registration = Object.assign(new EventTarget(), {
    installing: null,
    waiting: null,
    active: null,
    async update() { calls.push('check'); return registration; },
  }) as any;
  const worker = (build: string, state = 'installed') => {
    const w = Object.assign(new EventTarget(), {
      state,
      postMessage(data: any, ports: MessagePort[]) {
        if (data.type === 'build') ports[0].postMessage(build);
        if (data.type === 'activate-build') {
          assert.equal(data.build, build);
          calls.push('activate');
          registration.active = browser.controller = w;
          registration.waiting = null;
          w.state = 'activated';
          browser.dispatchEvent(new Event('controllerchange'));
        }
      },
    });
    return w;
  };
  browser.controller = registration.active = worker(initial, 'activated');
  return { calls, browser, registration, worker };
}

test('B26: current only after an update check and matching build response', async () => {
  const { registration, calls } = fixture();
  assert.equal((await checkUpdate(registration, initial)).state, 'current');
  assert.deepEqual(calls, ['check']);
  registration.update = async () => { throw new Error('offline'); };
  assert.equal((await checkUpdate(registration, initial)).state, 'failed');
  assert.equal((await checkUpdate(null, initial)).state, 'failed');
  assert.equal(runningVersion(), 'dev');
});

test('B26: check and defer leave the current build alone; lock before applying the selected update', async () => {
  const { registration, browser, worker, calls } = fixture();
  registration.waiting = worker(next);
  const checked = await checkUpdate(registration, initial);
  if (checked.state !== 'ready') throw new Error('no ready worker');
  assert.deepEqual(calls, ['check']);
  assert.equal(await installUpdate(checked, browser, async () => false), false);
  assert.deepEqual(calls, ['check']);
  assert.equal(await installUpdate(checked, browser, async () => { calls.push('lock'); return true; }), true);
  assert.deepEqual(calls, ['check', 'lock', 'activate']);
  assert.equal((await checkUpdate(registration, initial)).state, 'ready');
  assert.equal((await checkUpdate(registration, next)).state, 'current');
});

test('B26: replacing a waiting worker during a lock never installs another build', async () => {
  const { registration, browser, worker, calls } = fixture();
  registration.waiting = worker(next);
  const checked = await checkUpdate(registration, initial);
  if (checked.state !== 'ready') throw new Error('no candidate');
  const applied = await installUpdate(checked, browser, async () => {
    registration.waiting = worker('333333333333'); return true;
  });
  assert.equal(applied, false);
  assert.deepEqual(calls, ['check']);
});

test('B26: inspectUpdate checks waiting worker without network update', async () => {
  const { registration, worker, calls } = fixture();
  assert.equal(await inspectUpdate(registration, initial), null);
  registration.waiting = worker(next);
  const found = await inspectUpdate(registration, initial);
  assert.equal(found?.build, next);
  assert.equal(isUpdateCandidateValid(found), true);
  assert.deepEqual(calls, []);
  registration.waiting = worker('333333333333');
  assert.equal(isUpdateCandidateValid(found), false);
});

test('B26: update watcher detects background updatefound, throttles visibility returns, and rechecks on reconnect', async () => {
  const { registration, browser, worker, calls } = fixture();
  let nowMs = 1_000_000;
  let online = true;
  let visible = true;
  let onVisible: () => void = () => {};
  let onOnline: () => void = () => {};
  let onOffline: () => void = () => {};
  let pollTick: (() => void) | null = null;
  let cleared = 0;

  const seen: Array<string | null> = [];
  const watcher = createUpdateWatcher({
    getRegistration: async () => registration,
    getRunningVersion: () => initial,
    getServiceWorkerContainer: () => browser,
    isOnline: () => online,
    isVisible: () => visible,
    onVisibilityChange: (cb) => { onVisible = cb; return () => { onVisible = () => {}; }; },
    onOnline: (cb) => { onOnline = cb; return () => { onOnline = () => {}; }; },
    onOffline: (cb) => { onOffline = cb; return () => { onOffline = () => {}; }; },
    minIntervalMs: 60_000,
    pollIntervalMs: 1_800_000,
    now: () => nowMs,
    setIntervalFn: (cb) => { pollTick = cb; return 1 as unknown as ReturnType<typeof setInterval>; },
    clearIntervalFn: () => { cleared++; pollTick = null; },
  });
  watcher.subscribe((u: ReadyUpdate | null) => seen.push(u?.build ?? null));

  // Initial startup check runs once.
  await watcher.checkNow();
  assert.deepEqual(calls, ['check']);
  assert.deepEqual(seen, [null]);

  // Rapid return within 60s does not spam reg.update().
  nowMs += 10_000;
  onVisible();
  await watcher.checkNow();
  assert.deepEqual(calls, ['check']);

  // Browser-driven background updatefound -> installing -> installed notifies immediately without calling reg.update().
  const incoming = worker(next, 'installing');
  registration.installing = incoming;
  registration.dispatchEvent(new Event('updatefound'));
  assert.equal(watcher.getReady(), null);
  registration.installing = null;
  registration.waiting = incoming;
  incoming.state = 'installed';
  incoming.dispatchEvent(new Event('statechange'));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(watcher.getReady()?.build, next);
  assert.deepEqual(seen, [null, next]);
  assert.deepEqual(calls, ['check']);

  // Returning after minIntervalMs triggers a fresh check; a newer build replaces the waiting candidate.
  const newer = '333333333333';
  registration.update = async () => {
    calls.push('check2');
    registration.waiting = worker(newer);
    return registration;
  };
  nowMs += 60_000;
  onVisible();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ['check', 'check2']);
  assert.equal(watcher.getReady()?.build, newer);
  assert.deepEqual(seen, [null, next, newer]);

  // Network error on offline->online reconnect fails silently and preserves the valid waiting candidate.
  online = false;
  onOffline();
  registration.update = async () => { calls.push('check3'); throw new Error('network'); };
  online = true;
  onOnline();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(calls, ['check', 'check2', 'check3']);
  assert.equal(watcher.getReady()?.build, newer);

  // Manual check reporting current clears the candidate; periodic poll stops after dispose.
  watcher.reportResult({ state: 'current' });
  assert.equal(watcher.getReady(), null);
  assert.ok(pollTick !== null);
  watcher.dispose();
  assert.equal(cleared, 1);
  assert.equal(pollTick, null);
});

test('B26: update watcher stays inactive in dev builds', async () => {
  const { registration, calls } = fixture();
  registration.waiting = { state: 'installed' };
  const watcher = createUpdateWatcher({
    getRegistration: async () => registration,
    getRunningVersion: () => 'dev',
  });
  assert.equal(await watcher.checkNow({ force: true }), null);
  assert.deepEqual(calls, []);
  watcher.dispose();
});
