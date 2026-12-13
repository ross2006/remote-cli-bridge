const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-cli-test-'));
process.env.HOME = home;
const profiles = require('../plugin/profiles.cjs');
const { userText } = require('../plugin/wire.cjs');
const config = path.join(profiles.base, 'profiles.json');
const fixture = { host: '192.0.2.10', user: 'robot', identityFile: '~/.ssh/sample', direct: true };
fs.mkdirSync(profiles.base, { recursive: true });
fs.writeFileSync(config, JSON.stringify({ version: 1, profiles: {
  codex: fixture, claude: fixture, antigravity: fixture, grok: fixture,
} }));
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

function child(handler) {
  const process = new EventEmitter();
  process.stdout = new PassThrough();
  process.kill = () => { process.stdout.end(); queueMicrotask(() => process.emit('close', 0)); };
  const send = (packet) => process.stdout.write(JSON.stringify(packet) + '\n');
  process.stdin = new Writable({
    write(data, _, next) { handler(String(data), send, process.kill); next(); },
  });
  return process;
}

const routes = {};
profiles.ssh = async (profile, args, sample) => {
  assert(Array.isArray(args));
  return routes[profile.id](args, sample);
};
const codex = require('../plugin/codex.cjs');
const claude = require('../plugin/claude.cjs');
const native = require('../plugin/native.cjs');

test('profiles fail closed and prompts drop host briefing, paths and addresses', () => {
  assert.equal(profiles.getProfile('codex').proxy, null);
  assert.throws(() => profiles.getProfile('constructor'), /Unknown/);
  fs.writeFileSync(config, JSON.stringify({ version: 1, profiles: { codex: { ...fixture, direct: false } } }));
  assert.throws(() => profiles.getProfile('codex'), /verified loopback SOCKS5/);
  fs.writeFileSync(config, JSON.stringify({ version: 1, profiles: {
    codex: fixture, claude: fixture, antigravity: fixture, grok: fixture,
  } }));
  assert.equal(userText([
    { type: 'text', text: 'host context' },
    { type: 'text', text: 'Compare 192.0.2.3 and 2001:db8::2 with /Users/example/project and test.local\nDNS: a resolver' },
    { type: 'text', text: '<cindy-library-native-read> local stuff' },
  ]), 'Compare [IP omitted] and [IP omitted] with [local path omitted] and [local host omitted]\n[network configuration omitted]');
  assert.throws(() => userText([{ type: 'image', data: 'private' }]), /text only/);
});

test('Codex catalog, account quota, selected model, streamed output and turn usage', async () => {
  routes.codex = () => child((raw, send) => {
    const p = JSON.parse(raw);
    assert(!p.jsonrpc);
    const reply = (result) => send({ id: p.id, result });
    switch (p.method) {
      case 'initialize': return reply({ userAgent: 'codex fixture' });
      case 'model/list': return reply({ data: [
        { id: 'alpha', model: 'alpha', displayName: 'Alpha', isDefault: true },
        { id: 'beta', model: 'beta', displayName: 'Beta', defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
      ] });
      case 'account/rateLimits/read': return reply({ rateLimits: { primary: { usedPercent: 25, resetsAt: 1900000000 } } });
      case 'thread/start':
        assert.equal(p.params.sandbox, 'read-only');
        assert.equal(p.params.cwd, '/tmp');
        return reply({ thread: { id: 'thread' }, model: 'alpha' });
      case 'turn/start':
        assert.equal(p.params.model, 'beta');
        assert.equal(p.params.effort, 'low');
        assert.equal(p.params.input[0].text, 'Synthetic prompt');
        reply({ turn: { id: 'turn', status: 'inProgress' } });
        send({ method: 'item/agentMessage/delta', params: { threadId: 'thread', turnId: 'turn', delta: 'Hello' } });
        send({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread', turnId: 'turn',
          tokenUsage: { last: { inputTokens: 100, outputTokens: 2, cachedInputTokens: 73 } } } });
        send({ method: 'turn/completed', params: { threadId: 'thread', turn: { id: 'turn', status: 'completed' } } });
    }
  });
  const profile = profiles.getProfile('codex');
  const info = await codex.catalog(profile);
  assert.equal(info.models.length, 2);
  assert.equal(info.usage.windows[0].remainingPercent, 75);
  assert.equal(info.usage.windows[0].resetsAt, 1900000000000);
  const seen = [];
  const adapter = await codex.start(profile, null, (type, data) => seen.push([type, data]));
  try {
    const session = await adapter.open();
    assert.equal(session.options[0].currentValue, 'alpha');
    assert.equal(adapter.setModel('beta')[1].currentValue, 'medium');
    assert.throws(() => adapter.setEffort('max'), /unavailable/);
    assert.equal(adapter.setEffort('low')[1].currentValue, 'low');
    const reply = await adapter.prompt('Synthetic prompt');
    assert.equal(reply.usage.cachedReadTokens, 73);
    assert.equal(reply.output, 'Hello');
    assert.equal(seen[0][0], 'agent_message_chunk');
  } finally { adapter.close(); }
});

test('Claude uses supported headless authentication mode, optional sample and true token counts', async () => {
  let launches = 0;
  routes.claude = (args, sample) => {
    if (args.includes('--no-session-persistence')) return child((raw, send, close) => {
      for (const line of raw.trim().split('\n')) {
        const request = JSON.parse(line);
        const response = request.request.subtype === 'initialize' ? { models: [
          { value: 'haiku', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
          { value: 'sonnet', supportsEffort: false, supportedEffortLevels: ['low'] },
        ] } : { applied: { effort: 'medium' } };
        send({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id, response } });
      }
      close();
    });
    assert(args.includes('--bare'));
    assert(args.includes('--strict-mcp-config'));
    assert(args.includes('--allowedTools'));
    assert(args.some((arg) => arg.includes(sample.url)));
    assert.equal(args[args.indexOf('--effort') + 1], 'low');
    if (launches++ > 0) assert(args.includes('--resume'));
    return child((prompt, send, close) => {
      assert.equal(prompt, 'Analyze\n');
      send({ type: 'stream_event', event: { delta: { type: 'text_delta', text: 'Analysis' } } });
      send({ type: 'result', result: 'Analysis', usage: { output_tokens: 12 } });
      close();
    });
  };
  const sample = { url: 'http://127.0.0.1:30000/fake', localPort: 12345 };
  const profile = profiles.getProfile('claude');
  const catalog = await claude.catalog(profile);
  assert.equal(catalog.models.find((model) => model.id === 'haiku').defaultEffort, 'medium');
  assert.equal(catalog.models.find((model) => model.id === 'sonnet').efforts, undefined);
  const adapter = await claude.start(profile, sample, () => {});
  await adapter.open();
  assert.equal(adapter.setModel('haiku')[1].currentValue, 'medium');
  assert.throws(() => adapter.setEffort('max'), /unavailable/);
  assert.equal(adapter.setEffort('low')[1].currentValue, 'low');
  assert.deepEqual((await adapter.prompt('Analyze')).usage, { outputTokens: 12 });
  assert.equal((await adapter.prompt('Analyze')).output, 'Analysis');
  adapter.close();
});

for (const id of ['antigravity', 'grok']) {
  test(id + ' ACP handshake, model discovery, resumed session and denied client file request', async () => {
    let auth = 0, denied = 0;
    routes[id] = (args) => {
      if (args[0] === 'usage') {
        assert.equal(id, 'antigravity');
        assert.equal(args[1], '--json');
        const remote = child(() => {});
        remote.stdin.on('finish', () => {
          remote.stdout.write(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
            { name: 'Example pool', buckets: [
              { name: 'Weekly', remaining_fraction: 0, reset_time: '2030-01-01T00:00:00Z' },
              { name: 'Five hour', remaining_fraction: 0.98, disabled: true },
            ] },
          ] } } }));
          remote.kill();
        });
        return remote;
      }
      return child((raw, send) => {
      const request = JSON.parse(raw);
      const reply = (result) => send({ jsonrpc: '2.0', id: request.id, result });
      const model = { id: 'vendor-model', category: 'model', currentValue: 'first',
        options: [{ value: 'first', name: 'First' }, { value: 'second', name: 'Second' }] };
      if (request.id === 'private-read') {
        assert.equal(request.error.code, -32601);
        denied++;
      } else if (request.method === 'initialize') {
        assert.deepEqual(request.params.clientCapabilities, {});
        reply({ protocolVersion: 1, authMethods: id === 'grok' ? [{ id: 'cached_token' }] : [],
          agentCapabilities: { sessionCapabilities: { resume: {} } } });
      } else if (request.method === 'authenticate') {
        assert.equal(request.params.methodId, 'cached_token'); auth++; reply({});
      } else if (['session/new', 'session/resume'].includes(request.method)) {
        assert.equal(request.params.cwd, '/tmp');
        assert.deepEqual(request.params.mcpServers, []);
        reply({ sessionId: 'remote', configOptions: [model] });
      } else if (request.method === 'session/set_config_option') {
        assert.equal(request.params.configId, 'vendor-model');
        reply({ configOptions: [{ ...model, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        send({ jsonrpc: '2.0', id: 'private-read', method: 'fs/read_text_file', params: { path: '/etc/passwd' } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'remote',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Synthetic result' } } } });
        reply({ stopReason: 'end_turn', usage: { outputTokens: 3 } });
      }
      });
    };
    const profile = profiles.getProfile(id);
    const meta = await native.catalog(profile);
    assert.equal(meta.models[1].id, 'second');
    if (id === 'antigravity') assert.equal(meta.usage.windows[1].remainingPercent, 0);
    const adapter = await native.start(profile, null, () => {});
    try {
      assert.equal((await adapter.open('remote')).remoteId, 'remote');
      assert.equal((await adapter.setModel('second'))[0].currentValue, 'second');
      assert.equal((await adapter.prompt('Synthetic prompt')).output, 'Synthetic result');
      assert.equal(denied, 1);
      assert.equal(auth, id === 'grok' ? 2 : 0);
    } finally { adapter.close(); }
  });
}

test('loopback sample MCP only accepts its random URL and saves the actual calculation', async () => {
  const { sampleServer } = require('../plugin/sample.cjs');
  const sample = await sampleServer(30000);
  const url = sample.url.replace(':30000', ':' + sample.localPort);
  const rpc = async (method, params) => (await fetch(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method, params,
  }) })).json();
  try {
    assert.equal((await fetch(url + 'wrong')).status, 404);
    assert.equal((await fetch(url, { headers: { Origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion, '2025-06-18');
    assert.equal((await rpc('tools/list')).result.tools.length, 1);
    assert.equal((await rpc('tools/call', { name: 'read_file' })).error.code, -32601);
    const result = await rpc('tools/call', { name: 'run_sample_analysis', arguments: {} });
    const summary = JSON.parse(result.result.content[0].text);
    assert.equal(summary.mean_difference_b_minus_a, 4);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(profiles.base, 'results', summary.saved), 'utf8')).groups, summary.groups);
    await sample.save('Synthetic interpretation', { outputTokens: 3 });
    assert.equal(fs.readFileSync(path.join(profiles.base, 'results', path.dirname(summary.saved), 'interpretation.md'), 'utf8'), 'Synthetic interpretation\n');
  } finally { sample.close(); }
});

test('two Claude providers keep their own host, model allowlist, binding and usage', async () => {
  const { run } = require('../plugin/worker.cjs');
  const { bindProfile, resolveProfile } = require('../plugin/accounts.cjs');
  const first = { ...fixture, driver: 'claude', name: 'Account A', models: [{ id: 'haiku', name: 'Haiku' }] };
  const second = { ...fixture, host: '192.0.2.11', driver: 'claude', name: 'Account B', models: [{ id: 'sonnet', name: 'Sonnet' }] };
  const file = { version: 2, profiles: { 'first-cc': first, 'second-cc': second } };
  const savedConfig = fs.readFileSync(config);
  const dir = (n) => path.join(home, 'plugin-engine-accounts', 'remote-cli-bridge', 'claude',
    'cindy-aaaaaaaaaaaa-00000000-0000-4000-8000-00000000000' + n);
  fs.mkdirSync(dir(1), { recursive: true });
  fs.mkdirSync(dir(2), { recursive: true });
  for (const id of Object.keys(file.profiles)) {
    routes[id] = (args) => {
      if (args.includes('--no-session-persistence')) return child((_, __, close) => close());
      assert.deepEqual(args, ['--version']);
      const process = child(() => {});
      setImmediate(() => {
        process.stdout.write('2.1.0 (Claude Code)\n');
        process.kill();
      });
      return process;
    };
  }
  fs.writeFileSync(config, JSON.stringify(file));
  const params = (directory, secret) => ({ harnessId: 'claude', accountDir: directory, methodId: 'remote-profile', secret });
  try {
    const hostCatalog = await run('catalog');
    const claudeEntry = hostCatalog.find((item) => item.id === 'claude');
    assert.deepEqual(claudeEntry.models.map((model) => model.id), ['haiku', 'sonnet']);
    assert.equal(claudeEntry.accounts.methods[0].id, 'remote-profile');
    assert.deepEqual(await run('accountLogin', params(dir(1), 'first-cc')), { ok: true });
    assert.deepEqual(await run('accountLogin', params(dir(2), 'second-cc')), { ok: true });
    const status1 = await run('accountStatus', params(dir(1)));
    const status2 = await run('accountStatus', params(dir(2)));
    assert.equal(status1.identity.name, 'Account A');
    assert.equal(status2.identity.name, 'Account B');
    assert.notEqual(status1.fingerprint, status2.fingerprint);
    assert.deepEqual(status1.models, ['haiku']);
    assert.deepEqual(status2.models, ['sonnet']);
    assert.equal((await resolveProfile('claude', dir(1))).host, '192.0.2.10');
    assert.equal((await resolveProfile('claude', dir(2))).host, '192.0.2.11');
    assert.equal(await run('usage', params(dir(1))), null);
    const remote = await claude.start(await resolveProfile('claude', dir(1)), null, () => {});
    await remote.open();
    assert.throws(() => remote.setModel('sonnet'), /unavailable/);
    await assert.rejects(resolveProfile('claude'), /separate remote account/);
    await assert.rejects(bindProfile('claude', dir(1), 'second-cc'), /silently rebound/);
    fs.writeFileSync(config, JSON.stringify({ ...file, profiles: { ...file.profiles, 'first-cc': {
      ...first, host: '192.0.2.99',
    } } }));
    await assert.rejects(resolveProfile('claude', dir(1)), /host or login changed/);
    assert.equal((await resolveProfile('claude', dir(2))).host, '192.0.2.11');
  } finally {
    fs.writeFileSync(config, savedConfig);
  }
});

test('OpenCode applies its profile allowlist before a prompt and preserves model usage', async () => {
  const allowed = 'openrouter/z-ai/glm-5.4';
  const unavailable = 'zai-coding-plan/glm-5.4';
  let selected = unavailable;
  let effort = 'medium';
  routes['router-glm'] = (args) => {
    assert.deepEqual(args, ['acp']);
    return child((raw, send) => {
      const p = JSON.parse(raw);
      const reply = (result) => send({ id: p.id, result });
      const configOptions = () => [{ id: 'model', category: 'model', currentValue: selected,
        options: [{ value: unavailable, name: 'Direct' }, { value: allowed, name: 'Routed' }] },
        ...(selected === allowed ? [{ id: 'router-variant', category: 'thought_level', currentValue: effort,
          options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }] }] : [])];
      if (p.method === 'initialize') reply({ protocolVersion: 1 });
      if (p.method === 'session/new') reply({ sessionId: 'router', configOptions: configOptions() });
      if (p.method === 'session/set_config_option') {
        if (p.params.configId === 'router-variant') effort = p.params.value;
        else selected = p.params.value;
        reply({ configOptions: configOptions() });
      }
      if (p.method === 'session/prompt') {
        assert.equal(selected, allowed);
        assert.equal(effort, 'low');
        reply({ stopReason: 'end_turn', usage: { inputTokens: 6, outputTokens: 4 } });
      }
    });
  };
  const profile = profiles.getProfile('router-glm', { version: 2, profiles: { 'router-glm': {
    ...fixture, driver: 'opencode', models: [{ id: allowed, name: 'Router GLM' }],
  } } });
  const agent = await native.start(profile, null, () => {});
  try {
    const thread = await agent.open();
    assert.deepEqual(thread.options[0].options.map((option) => option.value), [allowed]);
    await assert.rejects(agent.setModel(unavailable), /not enabled/);
    assert.equal(thread.options[1].currentValue, 'medium');
    await assert.rejects(agent.setEffort('max'), /unavailable/);
    assert.equal((await agent.setEffort('low'))[1].currentValue, 'low');
    assert.deepEqual((await agent.prompt('Synthetic request')).usage, { inputTokens: 6, outputTokens: 4 });
  } finally { agent.close(); }
});

test('Claude controller stays connected only on confirmed missing host tools', async () => {
  const workspace = { controller: true, name: 'cindy_exec', tools: [{ name: 'Bash' }, { name: 'Read' }],
    url: 'http://127.0.0.1:4444/mcp' };
  const allowed = workspace.tools.map(({ name }) => 'mcp__cindy_exec__' + name);
  const init = { type: 'system', subtype: 'init', tools: allowed };
  const use = (name, id = 'a') => ({ type: 'assistant', message: {
    content: [{ type: 'tool_use', id, name, input: { command: 'private-fixture' } }] } });
  const result = (id, content, error = true) => ({ type: 'user', message: {
    content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content }] } });
  const missing = (name) => '<tool_use_error>Error: No such tool available: ' + name + '. Tool disabled.</tool_use_error>';
  const done = { type: 'result', subtype: 'success', result: 'continued', usage: { output_tokens: 12 } };
  async function run(events, ok) {
    const seen = [];
    let killed = false;
    routes.claude = (args) => {
      if (args.includes('--no-session-persistence')) return child((raw, send, close) => close());
      assert.equal(args[args.indexOf('--tools') + 1], '');
      assert.equal(args[args.indexOf('--allowedTools') + 1], allowed.join(','));
      assert(args.includes('--strict-mcp-config') && args.includes('--disable-slash-commands'));
      const proc = child((raw, send) => {
        for (const event of [...events, done]) {
          if (killed) break;
          send(event);
        }
        if (!killed) finish();
      });
      // The fixture uses kill for normal EOF as well. Track explicit adapter kills separately.
      const finish = proc.kill;
      proc.kill = () => { killed = true; finish(); };
      return proc;
    };
    const agent = await claude.start(profiles.getProfile('claude'), workspace, (type, data) => seen.push({ type, ...data }));
    try {
      await agent.open();
      if (ok) {
        const reply = await agent.prompt('fixture');
        assert.equal(reply.output, 'continued');
        assert.equal(reply.usage.outputTokens, 12);
        assert.equal(killed, false);
        assert.equal(seen.filter(x => x.type === 'tool_call_update' && x.status === 'failed').length, 2);
      } else {
        await assert.rejects(agent.prompt('fixture'), /controller|host tool/i);
      }
      assert(!JSON.stringify(seen).includes('private-fixture'));
    } finally { agent.close(); }
  }
  await run([init, use('Bash'), use('Read', 'b'), result('b', [{ type: 'text', text: missing('Read') }]),
    result('a', missing('Bash')), use(allowed[0], 'c'), result('c', 'ok', false)], true);
  for (const cases of [
    [{ ...init, tools: [...allowed, 'Bash'] }], [init, use('mcp__foreign__Bash')],
    [use('Bash'), result('a', missing('Bash'))], [init, use('Bash')],
    [init, use('Bash'), result('a', missing('Read'))], [init, use('Bash'), result('a', missing('Bash'), false)],
    [init, use('Bash'), result('a', 'permission denied')], [init, use('Bash'), result('wrong', missing('Bash'))],
    [init, use('Bash'), use(allowed[0]), result('a', missing('Bash'))],
  ]) await run(cases, false);
});
