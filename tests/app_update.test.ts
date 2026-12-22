import test from 'node:test';
import assert from 'node:assert/strict';
import { checkUpdate, installUpdate, runningVersion } from '../web/src/adapters/appUpdate.ts';

const initial = '111111111111', next = '222222222222';
function fixture() {
  const calls: string[] = [];
  const browser = new EventTarget() as any;
  const registration = { installing: null, waiting: null, active: null,
    async update() { calls.push('check'); return registration; } } as any;
  const worker = (build: string) => {
    const w = Object.assign(new EventTarget(), {
      state: 'installed',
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
  browser.controller = registration.active = worker(initial);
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
