const crypto = require('node:crypto');
const readline = require('node:readline');
const fs = require('node:fs/promises');
const path = require('node:path');
const { base, safeId } = require('./profiles.cjs');
const { accountDirectory, resolveProfile } = require('./accounts.cjs');
const { userText, safeUsage, effortConfig } = require('./wire.cjs');
const { sampleServer } = require('./sample.cjs');
const native = require('./native.cjs');
const providers = { codex: require('./codex.cjs'), claude: require('./claude.cjs'), opencode: native, acp: native };
const { version } = require('./ghost.json');
const statePath = path.join(base, 'sessions');
const sessionIdPattern = /^[a-f0-9-]{36}$/;
const stopReasons = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled']);
const usageKeys = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens', 'thoughtTokens'];

async function store(id, record) {
  await fs.mkdir(statePath, { recursive: true, mode: 0o700 });
  const filename = path.join(statePath, id + '.json');
  const pending = filename + '.' + crypto.randomUUID() + '.tmp';
  try {
    await fs.writeFile(pending, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    await fs.rename(pending, filename);
  } finally { await fs.rm(pending, { force: true }); }
}

function start(provider, args = process.argv.slice(2)) {
  const directory = accountDirectory(args);
  let active, opening = false, stopped = false;
  const input = readline.createInterface({ input: process.stdin });
  const write = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const stop = () => {
    stopped = true;
    active?.adapter.close();
    active?.sample?.close();
  };
  async function open(existing) {
    if (opening || active) throw new Error('Open a separate ACP connection for another chat.');
    opening = true;
    let sample, adapter;
    try {
      const profile = await resolveProfile(provider, directory);
      let previous;
      if (existing) {
        if (typeof existing !== 'string' || !sessionIdPattern.test(existing)) throw new Error('Invalid chat ID.');
        previous = JSON.parse(await fs.readFile(path.join(statePath, existing + '.json'), 'utf8'));
        if (previous.profileId !== profile.id || previous.routeKey !== profile.routeKey) {
          throw new Error('This chat belongs to another remote account.');
        }
      }
      const id = existing ?? crypto.randomUUID();
      const notify = (sessionUpdate, fields) => write({ method: 'session/update', params: {
        sessionId: id, update: { sessionUpdate, ...fields },
      } });
      sample = await sampleServer(profile.samplePort);
      adapter = await providers[provider].start(profile, sample, notify);
      const result = await adapter.open(previous?.started ? previous.remoteId : undefined);
      let options = result.options;
      if (previous?.model && options?.[0]?.options.some((option) => option.value === previous.model)) {
        options = await adapter.setModel(previous.model);
        if (previous.effort && previous.effort !== 'auto' && options.find((option) => option.id === effortConfig)?.options
          .some((option) => option.value === previous.effort)) {
          options = await adapter.setEffort(previous.effort);
        }
      }
      if (stopped) throw new Error('The Cindy connection ended.');
      const record = { profileId: profile.id, routeKey: profile.routeKey, remoteId: result.remoteId,
        model: options?.[0]?.currentValue, effort: options?.find((option) => option.id === effortConfig)?.currentValue,
        started: Boolean(previous?.started) || provider !== 'claude' };
      await store(id, record);
      active = { id, adapter, sample, record, turning: false, cancelled: false };
      return { sessionId: id, ...(options?.length ? { configOptions: options } : {}) };
    } catch (error) {
      adapter?.close();
      sample?.close();
      throw error;
    } finally { opening = false; }
  }

  async function handle(packet) {
    const params = packet.params ?? {};
    if (packet.method === 'initialize') {
      return { protocolVersion: 1, agentInfo: { name: 'cindy-remote-cli', version },
        agentCapabilities: { promptCapabilities: {}, sessionCapabilities: { resume: {} } } };
    }
    if (packet.method === 'session/new') return open(null);
    if (packet.method === 'session/resume') return open(params.sessionId);
    if (!active || params.sessionId !== active.id) throw new Error('Create a chat first.');
    const { adapter, record, sample, id } = active;
    if (packet.method === 'session/set_config_option') {
      if (!['model', effortConfig].includes(params.configId) || typeof params.value !== 'string'
        || !safeId.test(params.value) || active.turning || active.configuring) {
        throw new Error('Select a valid model or effort between turns.');
      }
      active.configuring = true;
      try {
        const options = params.configId === 'model' ? await adapter.setModel(params.value) : await adapter.setEffort(params.value);
        record.model = options?.[0]?.currentValue;
        const effort = options?.find((option) => option.id === effortConfig)?.currentValue;
        record.effort = effort === 'auto' ? undefined : effort;
        await store(id, record);
        return { configOptions: options };
      } finally { active.configuring = false; }
    }
    if (packet.method === 'session/prompt') {
      if (active.turning || active.configuring) throw new Error('Wait for the active turn or model setting.');
      const text = userText(params.prompt);
      active.turning = true;
      active.cancelled = false;
      try {
        const result = await adapter.prompt(text);
        const usage = safeUsage(result.usage, usageKeys.map((key) => [key, key]));
        const stopReason = active.cancelled ? 'cancelled' : stopReasons.has(result.stopReason) ? result.stopReason : 'end_turn';
        if (stopReason !== 'cancelled') {
          record.started = true;
          await store(id, record);
          await sample?.save(result.output, usage);
        }
        return { stopReason, ...(Object.keys(usage).length ? { usage } : {}) };
      } catch (error) {
        if (!active.cancelled) throw error;
        return { stopReason: 'cancelled' };
      } finally { active.turning = false; }
    }
    if (packet.method === 'session/cancel') {
      if (active.turning) {
        active.cancelled = true;
        await adapter.cancel();
      }
      return {};
    }
    throw new Error('This ACP method is unavailable.');
  }

  input.on('line', (line) => {
    if (line.length > 200000) return;
    let packet;
    try { packet = JSON.parse(line); } catch { return; }
    if (typeof packet?.method !== 'string') return;
    handle(packet).then((result) => {
      if (packet.id !== undefined) write({ id: packet.id, result });
    }, (error) => {
      if (packet.id !== undefined) {
        const message = error?.code ? 'Local connector I/O failed.' : String(error?.message ?? 'The connector failed.').slice(0, 200);
        write({ id: packet.id, error: { code: -32000, message } });
      }
    });
  });
  input.on('close', stop);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { stop(); input.close(); });
}

module.exports = { start, providers };
