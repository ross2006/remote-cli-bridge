const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-fixture-')));
process.env.HOME = home;
const profiles = require('../plugin/profiles.cjs');
const { run } = require('../plugin/worker.cjs');
const { bindProfile, resolveProfile } = require('../plugin/accounts.cjs');
const { providers } = require('../plugin/session.cjs');
const { workspaceServer } = require('../plugin/workspace.cjs');
const { LoginRequired, redact } = require('../plugin/wire.cjs');
const { quota } = require('../plugin/claude.cjs');
const { sampleServer } = require('../plugin/sample.cjs');
const manifest = require('../plugin/ghost.json');
const fixtures = require('../profiles.example.json');
const config = path.join(profiles.base, 'profiles.json');
fs.mkdirSync(profiles.base, { recursive: true });
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function account() {
  const dir = path.join(home, 'plugin-engine-accounts', 'fixture', 'claude', 'cindy-112233445566-' + crypto.randomUUID());
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('one provider with or without profiles, shared 32 account limit, separate bindings', async () => {
  assert.deepEqual(manifest.harnesses.map((h) => h.name), ['Remote CLI Bridge']);
  assert.deepEqual(manifest.node.entries, manifest.harnesses.map((h) => h.entry));
  assert.equal((await run('catalog')).length, 1);
  fs.writeFileSync(config, JSON.stringify(fixtures));
  const catalog = await run('catalog');
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].remoteWorkspace, true);
  assert.equal(catalog[0].id, manifest.harnesses[0].id);
  assert.equal(profiles.listProfiles().length, Object.keys(fixtures.profiles).length);
  const many = { version: 2, profiles: {} };
  for (let i = 0; i < 32; i++) many.profiles['p' + i] = fixtures.profiles['claude-west'];
  assert.equal(profiles.listProfiles(many).length, 32);
  many.profiles.extra = fixtures.profiles['codex-work'];
  assert.throws(() => profiles.listProfiles(many), /32/);
  for (const id of Object.keys(fixtures.profiles)) {
    const dir = account();
    await bindProfile('claude', dir, id);
    const profile = await resolveProfile('claude', dir);
    assert.equal(profile.driver, fixtures.profiles[id].driver);
    if (id !== 'claude-east') await assert.rejects(bindProfile('claude', dir, 'claude-east'), /rebound/);
  }
});

test('status does not falsely request sign-in on transient failure, and quota is remaining', async (t) => {
  const dir = account();
  assert.deepEqual(await run('accountStatus', { harnessId: 'claude', accountDir: dir }), { state: 'signed-out' });
  await bindProfile('claude', dir, 'codex-work');
  t.mock.method(providers.codex, 'catalog', async () => { throw new Error('Disconnected'); });
  await assert.rejects(run('accountStatus', { harnessId: 'claude', accountDir: dir }), /unavailable/);
  const next = account();
  await bindProfile('claude', next, 'grok');
  t.mock.method(providers.acp, 'catalog', async () => { throw new LoginRequired(); });
  assert.deepEqual(await run('accountStatus', { harnessId: 'claude', accountDir: next }), { state: 'signed-out' });
  const usage = quota({ rate_limits: { limits: [{ kind: 'session', percent_precise: 19.6, resets_at: 1900000000 }] } });
  assert.equal(usage.windows[0].remainingPercent, 80.4);
  assert.equal(usage.windows[0].resetsAt, 1900000000000);
});

async function call(server, name, args) {
  const response = await fetch(server.url.replace(':' + server.remotePort + '/', ':' + server.localPort + '/'), {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return response.json();
}
test('real projects cannot silently run the synthetic demo', async (t) => {
  const service = await sampleServer(30000);
  t.after(() => service.close());
  service.begin('Inspect /3');
  assert.match((await call(service, 'run_sample_analysis', {})).error.message, /disabled/);
  service.begin('/sample');
  assert.ok((await call(service, 'run_sample_analysis', {})).result);
});

test('controller handshake, redaction, permission denial, completion, and turn shutdown', async (t) => {
  const secret = crypto.randomUUID();
  let calls = 0;
  const mock = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + secret);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { id, method } = JSON.parse(body);
    const result = method === 'initialize' ? { serverInfo: { name: 'cindy_exec' } }
      : method === 'tools/list' ? { tools: ['Read', 'Unknown'].map((name) => ({ name, inputSchema: { type: 'object' } })) }
        : { content: [{ type: 'text', text: secret + ' 192.0.2.2 /Users/example/path 2001:db8::1\nDNS: example.test\nTZ=Asia/Tokyo' }] };
    if (method === 'tools/call') calls++;
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
  t.after(() => { mock.close(); mock.closeAllConnections(); });
  const endpoint = { name: 'cindy_exec', type: 'http', headers: [{ name: 'Authorization', value: 'Bearer ' + secret }],
    url: 'http://127.0.0.1:' + mock.address().port + '/mcp/cindy_exec' };
  await assert.rejects(workspaceServer({}, { mcpServers: [endpoint, endpoint] }, true), /requires/);
  await assert.rejects(workspaceServer({}, { mcpServers: [{ ...endpoint, url: 'http://192.0.2.2:3000/mcp/cindy_exec' }] }, true), /Invalid/);
  let allowed = false;
  const events = [];
  const server = await workspaceServer({}, { mcpServers: [endpoint] }, true, async () => allowed, (type, data) => events.push(data));
  t.after(() => server.close());
  assert.deepEqual(server.tools.map((tool) => tool.name), ['Read']);
  assert(!JSON.stringify(server).includes(secret));
  server.begin();
  assert((await call(server, 'Read', {})).result.isError);
  assert.equal(calls, 0);
  allowed = true;
  const reply = JSON.stringify(await call(server, 'Read', {}));
  assert.equal(calls, 1);
  assert(!reply.includes(secret));
  assert.doesNotMatch(reply, /192\.0|2001:|Tokyo|example/);
  assert.equal(events.at(-1).status, 'completed');
  server.stop();
  assert((await call(server, 'Read', {})).result.isError);
  assert.equal(calls, 1);
});

test('Mac selected root, real file operations and sandbox boundaries', { skip: process.platform !== 'darwin' }, async (t) => {
  const project = path.join(home, '研究');
  fs.mkdirSync(path.join(project, '3'), { recursive: true });
  fs.mkdirSync(path.join(project, 'analysis_2', 'venv'), { recursive: true });
  fs.mkdirSync(path.join(project, '.ssh'));
  fs.writeFileSync(path.join(project, '.ssh', 'fixture'), 'hidden');
  fs.writeFileSync(path.join(home, 'outside'), 'outside');
  fs.symlinkSync(path.join(home, 'outside'), path.join(project, 'link'));
  fs.writeFileSync(path.join(project, '3', 'scores'), '7\n12\n23\n');
  const service = await workspaceServer({}, { cwd: project }, false, async () => true, () => {});
  t.after(() => service.close());
  service.begin();
  const command = 'set -e\nawk \'{s+=$1} END{print s}\' 3/scores > 3/total\n' +
    'for f in .ssh/fixture ../outside link /etc/resolv.conf; do if cat "$f" 2>/dev/null; then exit 5; fi; done\n' +
    'if echo hi > ../escaped; then exit 6; fi\ncat 3/total';
  const response = await call(service, 'Bash', { command });
  const text = response.result.content[0].text;
  assert.equal(response.result.isError, false, text);
  assert.match(JSON.parse(text).output, /42/);
  assert.equal(fs.readFileSync(path.join(project, '3', 'total'), 'utf8'), '42\n');
  assert(!fs.existsSync(path.join(home, 'escaped')));
  const custom = path.join(project, '.tools', 'bin');
  fs.mkdirSync(custom, { recursive: true });
  fs.writeFileSync(path.join(custom, 'project-tool'), '#!/bin/sh\nsort -nr 3/scores | head -1\n', { mode: 0o700 });
  const pipeline = await call(service, 'Bash', { command: 'project-tool | tee 3/largest' });
  assert.equal(pipeline.result.isError, false);
  assert.equal(fs.readFileSync(path.join(project, '3', 'largest'), 'utf8'), '23\n');
  const forbidden = await call(service, 'Bash', { command: '/usr/bin/ssh -V' });
  assert.equal(forbidden.result.isError, true);
  await assert.rejects(workspaceServer({}, { cwd: home }, false), /specific/);
});

test('ACP dispatches by profile and refuses unsupported cross-device tasks without login errors', async (t) => {
  const dir = account();
  await bindProfile('claude', dir, 'codex-work');
  const child = spawn(process.execPath, [path.resolve(__dirname, '../plugin/claude-harness.cjs'),
    '--cindy-account-dir', dir, '--cindy-remote-workspace']);
  t.after(() => child.kill());
  const stream = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function request(id, method) {
    child.stdin.write(JSON.stringify({ id, method, params: {} }) + '\n');
    return JSON.parse((await stream.next()).value);
  }
  assert.equal((await request(1, 'initialize')).result.agentCapabilities.mcpCapabilities.http, true);
  const reply = await request(2, 'session/new');
  assert.equal(reply.error.code, -32603);
  assert.match(reply.error.message, /Claude Code/);
  child.stdin.end();
});

test('filters network and regional metadata while keeping relative file names', () => {
  const result = redact('3/scores.csv\nDNS servers: test.example\nAsia/Tokyo UTC+09:00 2001:db8::1 192.0.2.1\nLANG=en_US.UTF-8');
  assert.match(result, /3\/scores/);
  assert.doesNotMatch(result, /Tokyo|test.example|2001|192\.0|en_US/);
});
