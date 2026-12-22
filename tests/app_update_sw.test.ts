import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('installing an update does not immediately replace the running worker', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  let skipped = 0;
  const self = { addEventListener: (name: string, handler: any) => { handlers[name] = handler; }, skipWaiting: () => { skipped++; }, location: { origin: 'https://test.invalid' }, clients: { claim() {} } };
  const caches = { open: async () => ({ addAll: async () => {} }) };
  vm.runInNewContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), { self, caches, URL });
  let pending: Promise<unknown> | undefined;
  handlers.install({ waitUntil(p: Promise<unknown>) { pending = p; } });
  await pending;
  assert.equal(skipped, 0);
});

test('B26: installed worker identifies its build, activation requires that exact build', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  let skipped = 0;
  const self = { addEventListener: (key: string, f: any) => { handlers[key] = f; },
    skipWaiting: async () => { skipped++; } };
  const body = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8')
    .replace('__PWDMNGR_CACHE_NAME__', 'pwdmngr-v2-abcde1234567');
  vm.runInNewContext(body, {self, URL});
  const reply: string[] = [];
  const send = async (data: unknown) => {
    let pending: Promise<void> | undefined;
    handlers.message?.({data, ports: [{postMessage: (id: string) => reply.push(id)}],
      waitUntil(p: Promise<void>) { pending = p; }});
    await pending;
  };
  await send({type: 'build'});
  assert.deepEqual(reply, ['abcde1234567']);
  await send({type: 'activate-build', build: 'different'});
  assert.equal(skipped, 0);
  await send({type: 'activate-build', build: reply[0]});
  assert.equal(skipped, 1);
});

test('activation leaves all existing caches untouched', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  let claims = 0, deletes = 0;
  const self = { addEventListener: (name: string, handler: any) => { handlers[name] = handler; }, location: { origin: 'https://test.invalid' }, clients: { claim: async () => { claims++; } } };
  const caches = { keys: async () => ['other-app', 'pwdmngr-old'], delete: async () => { deletes++; } };
  vm.runInNewContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), { self, caches, URL });
  let pending: Promise<unknown> | undefined;
  handlers.activate({ waitUntil(p: Promise<unknown>) { pending = p; } });
  await pending;
  assert.equal(claims, 1);
  assert.equal(deletes, 0);
});

test('navigation uses its own cached shell and API requests bypass the worker', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  const self = { addEventListener: (name: string, handler: any) => { handlers[name] = handler; }, location: { origin: 'https://test.invalid' } };
  let network = 0;
  const cache = { match: async (key: string) => key === '/index.html' ? 'old-shell' : undefined };
  const caches = { open: async () => cache };
  vm.runInNewContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), { self, caches, URL, fetch: () => { network++; throw Error('unexpected network'); } });
  let result: Promise<unknown> | undefined;
  handlers.fetch({ request: { url: 'https://test.invalid/', method: 'GET', mode: 'navigate' }, respondWith(p: Promise<unknown>) { result = p; } });
  assert.equal(await result, 'old-shell');
  result = undefined;
  handlers.fetch({ request: { url: 'https://test.invalid/api/vault', method: 'GET', mode: 'cors' }, respondWith(p: Promise<unknown>) { result = p; } });
  assert.equal(result, undefined);
  assert.equal(network, 0);
});
