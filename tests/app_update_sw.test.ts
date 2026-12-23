import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('installing an update does not immediately replace the running worker', async () => {
  const handlers: Record<string, (event: any) => void> = {};
  let skipped = 0;
  const self = { addEventListener: (name: string, handler: any) => { handlers[name] = handler; }, skipWaiting: () => { skipped++; }, location: { origin: 'https://test.invalid' }, clients: { claim() {} } };
  const requests: Request[] = [];
  const caches = { open: async () => ({ addAll: async (entries: (string | Request)[]) => {
    for (const entry of entries) requests.push(typeof entry === 'string'
      ? new Request(new URL(entry, self.location.origin)) : entry);
  } }) };
  vm.runInNewContext(readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8'), { self, caches, URL, Request });
  let pending: Promise<unknown> | undefined;
  handlers.install({ waitUntil(p: Promise<unknown>) { pending = p; } });
  await pending;
  assert.equal(skipped, 0);
  const documents = requests.filter(r => r.url.endsWith('/') || r.url.endsWith('.html'));
  assert.deepEqual(documents.map(r => r.url), ['https://test.invalid/']);
  assert.equal(documents[0].redirect, 'error');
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

function navigationFixture(root: Response | undefined, network: typeof fetch) {
  const handlers: Record<string, (event: any) => void> = {};
  const self = { addEventListener: (name: string, handler: any) => { handlers[name] = handler; }, location: { origin: 'https://test.invalid' } };
  const legacy = Object.defineProperty(new Response('followed redirect'), 'redirected', { value: true });
  const lookups: string[] = [];
  const caches = { open: async (name: string) => {
    assert.equal(name, 'pwdmngr-v2-abcde1234567');
    return { match: async (key: string) => {
      lookups.push(key);
      return key === '/' ? root : key === '/index.html' ? legacy : undefined;
    } };
  } };
  const body = readFileSync(new URL('../web/public/sw.js', import.meta.url), 'utf8')
    .replace('__PWDMNGR_CACHE_NAME__', 'pwdmngr-v2-abcde1234567');
  vm.runInNewContext(body, { self, caches, URL, Request, Response, fetch: network });
  function request(path: string, mode = 'navigate') {
    let result: Promise<Response> | undefined;
    handlers.fetch({ request: { url: new URL(path, self.location.origin).href, method: 'GET', mode },
      respondWith(p: Promise<Response>) { result = p; } });
    return result;
  }
  return { request, lookups };
}

test('offline navigation uses only the direct root even if a redirected index exists', async () => {
  const direct = new Response('installed shell');
  const { request, lookups } = navigationFixture(direct, async () => { throw Error('unexpected network'); });
  for (const path of ['/', '/index.html', '/?launch=1', '/nested']) {
    assert.equal(await request(path), direct, path);
  }
  assert.deepEqual(lookups, ['/', '/', '/', '/']);
  assert.equal(request('/api/vault', 'cors'), undefined);
  assert.equal(request('/api/health'), undefined);
  assert.equal(request('https://other.invalid/'), undefined);
});

test('missing or redirected shell fetches the direct root without following redirects', async () => {
  const followed = Object.defineProperty(new Response('redirected'), 'redirected', { value: true });
  for (const cached of [undefined, followed, Response.redirect('https://test.invalid/', 307)]) {
    const direct = new Response('direct');
    const { request } = navigationFixture(cached, async (input, init) => {
      const req = new Request(input, init);
      assert.equal(req.url, 'https://test.invalid/');
      assert.equal(req.redirect, 'error');
      return direct;
    });
    assert.equal(await request('/index.html?launch=1'), direct);
  }
});
