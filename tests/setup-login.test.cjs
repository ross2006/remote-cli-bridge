const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-fixture-'));
process.env.HOME = home;
const { setupLogin } = require('../plugin/setup-login.cjs');
const { run } = require('../plugin/worker.cjs');
const { base } = require('../plugin/profiles.cjs');
const { bindProfile, resolveProfile } = require('../plugin/accounts.cjs');
const draft = { id: 'demo-1', action: 'connect', driver: 'claude', host: '192.0.2.1', user: 'agent',
  identityFile: '~/.ssh/example', expectedPeer: '198.51.100.2', port: 22, proxyPort: 17893, name: 'Sample' };
test.after(() => fs.rmSync(home, { recursive:true, force:true }));

async function start(t, probe = async () => ({ models: [] })) {
  const dir = path.join(home, 'plugin-engine-accounts', 'fixture', 'claude', 'cindy-112233445566-' + crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  const job = new AbortController();
  t.after(() => job.abort());
  let opened;
  const ready = new Promise((resolve) => { opened = resolve; });
  const result = setupLogin({ signal:job.signal, open:opened, probe,
    bind:(id, fp) => bindProfile('claude', dir, id, fp) });
  const url = new URL(await ready);
  const post = (data, headers = {}) => fetch(url.origin + '/setup', { method:'POST',
    headers: { 'Content-Type':'application/json', 'X-Bridge-Setup':url.hash.slice(1), Origin:url.origin, ...headers },
    body: JSON.stringify(data) });
  return { url, post, result, dir, job };
}

test('Mac onboarding publishes Add account on an empty install without reporting a login', { skip: process.platform !== 'darwin' }, async () => {
  const [entry] = await run('catalog', { includeSetup:true });
  assert.equal(entry.available, true);
  assert.equal(entry.models, undefined);
  assert.equal(entry.accounts.methods.length, 1);
  assert.equal(entry.accounts.methods[0].kind, 'browser');
  assert.deepEqual(await run('accountStatus', { harnessId:'claude' }), { state:'signed-out' });
});

test('browser setup is loopback only, verifies before saving, and binds once', async (t) => {
  let fail = true;
  const { url, post, dir, result } = await start(t, async () => {
    if (fail) throw new Error('SOCKS5 rejected');
    return { models: [] };
  });
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.pathname, '/');
  assert.equal((await post({ action:'list' }, { 'X-Bridge-Setup':'' })).status, 403);
  assert.equal((await post({ action:'list' }, { Origin:'https://example.test' })).status, 403);
  assert.equal((await post({ action:'remove' })).status, 400);
  assert.equal((await fetch(url.origin + '/profiles.json')).status, 403);
  const state = await (await post({ action:'list' })).json();
  const params = { ...draft, revision:state.revision };
  assert.equal((await (await post(params)).json()).ok, false);
  assert.equal(fs.existsSync(path.join(base,'profiles.json')), false);
  fail = false;
  assert.equal((await (await post(params)).json()).connected, true);
  assert.deepEqual(await result, { ok:true });
  assert.equal((await resolveProfile('claude', dir)).name, 'Sample');
  await assert.rejects(post(params));
  const next = await start(t);
  const listing = await (await next.post({ action:'list' })).json();
  assert(!JSON.stringify(listing).includes(draft.host));
  assert((await (await next.post({ action:'select', id:draft.id })).json()).ok);
  assert.equal((await resolveProfile('claude', next.dir)).id,draft.id);
});

test('Cindy cancellation during a probe cannot create a binding or save the draft', async (t) => {
  let confirm, release;
  const checking = new Promise((r) => { confirm = r; });
  const done = new Promise((r) => { release = r; });
  const { post, job, result, dir } = await start(t, async () => { confirm(); await done; return { models:[] }; });
  const { revision } = await (await post({ action:'list' })).json();
  const response = post({ ...draft, id:'cancelled', revision }).catch(() => null);
  await checking;
  job.abort();
  release();
  assert.equal((await result).error, 'cancelled');
  await response;
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await run('connections', { action:'list' })).revision, revision);
});
