const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-fixture-'));
process.env.HOME = home;
const { base, getProfile } = require('../plugin/profiles.cjs');
const { run } = require('../plugin/worker.cjs');
const { providers } = require('../plugin/session.cjs');
const file = path.join(base, 'profiles.json');
const send = (data) => run('connections', data);
const list = () => send({ action: 'list' });
const draft = { id: 'demo-1', driver: 'claude', host: '192.0.2.1', user: 'demo-user', port: 22,
  identityFile: '~/.ssh/example', proxyPort: 17893, expectedPeer: '198.51.100.2', workspacePort: 18345 };
test.afterEach(() => fs.rmSync(base, { recursive: true, force: true }));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('fresh install, connection probe, atomic save, masked edit and removal', async (t) => {
  const manifest = require('../plugin/ghost.json');
  assert.equal(manifest.settingsHtml, 'settings.html');
  const { revision, items } = await list();
  assert.deepEqual(items, []);
  const check = t.mock.method(providers.claude, 'catalog', async (p) => ({ models: p.models }));
  const probe = await send({ ...draft, revision, action: 'test' });
  assert.equal(probe.count, 3);
  assert.equal(check.mock.callCount(), 1);
  assert.equal(fs.existsSync(file), false);
  const saved = await send({ ...draft, revision, action: 'save' });
  assert(saved.ok);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].claudeAuth, 'existing');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal((await run('catalog'))[0].remoteWorkspace, true);
  for (const value of [draft.host, draft.user, draft.identityFile, draft.expectedPeer]) {
    assert(!JSON.stringify(saved).includes(value));
  }
  const edited = await send({ revision: saved.revision, action: 'save', id: draft.id, editing: true,
    driver: draft.driver, port: 22, proxyPort: 17893, models: ['haiku'] });
  assert(edited.ok);
  const profile = getProfile(draft.id);
  assert.equal(profile.host, draft.host);
  assert.equal(profile.proxy.expectedPeer, draft.expectedPeer);
  assert.equal(profile.workspacePort, undefined);
  assert.deepEqual(profile.models.map((m) => m.id), ['haiku']);
  const stale = await send({ revision: saved.revision, action: 'remove', id: draft.id });
  assert.equal(stale.ok, false);
  const removed = await send({ revision: edited.revision, action: 'remove', id: draft.id });
  assert.deepEqual(removed.items, []);
  assert.equal((await run('catalog'))[0].available, false);
});

test('no implicit direct mode, unsafe inputs and duplicate IDs fail without overwriting', async () => {
  const { revision } = await list();
  for (const invalid of [{ host: 'server.example' }, { expectedPeer: '', direct: true }, { identityFile: 'PRIVATE KEY' },
    { proxyPort: 0 }, { workspacePort: 80 }, { models: ['a','a'] }, { id: '../wrong' }]) {
    assert.equal((await send({ ...draft, revision, action: 'save', ...invalid })).ok, false);
  }
  assert.equal(fs.existsSync(file), false);
  const first = await send({ ...draft, revision, action: 'save' });
  assert.equal((await send({ ...draft, action: 'save', revision: first.revision, user: 'changed' })).ok, false);
  const second = await send({ ...draft, id: 'demo-2', driver: 'codex', revision: first.revision, action: 'save' });
  assert.equal(second.items.length, 2);
  assert.equal(getProfile(draft.id).user, draft.user);
  assert.equal(getProfile('demo-2').driver, 'codex');
  assert.equal((await run('catalog')).length, 1);
});

test('unreadable or unsupported existing config is preserved', async () => {
  fs.mkdirSync(base, { recursive: true });
  for (const raw of ['bad file', JSON.stringify({ version: 1, profiles: {} })]) {
    fs.writeFileSync(file, raw);
    const state = await list();
    const result = await send({ ...draft, revision: state.revision, action: 'save' });
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), raw);
  }
});
