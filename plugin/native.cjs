const { Wire, picker, effortMetadata } = require('./wire.cjs');
const { publicModels, ssh, safeId, visibleModels } = require('./profiles.cjs');

function modelOption(result) {
  return result.configOptions?.find((option) => option.category === 'model' || option.id === 'model');
}

function thoughtOption(result) {
  return result.configOptions?.find((option) => option.category === 'thought_level'
    || ['thought_level', 'reasoning_effort'].includes(option.id));
}

function modelOptions(result) {
  const model = modelOption(result);
  const thought = thoughtOption(result);
  const current = model?.currentValue ?? result.models?.currentModelId;
  const levels = thought?.options?.flatMap((group) => group.options ?? [group]).map((option) => option.value);
  const metadata = effortMetadata(levels, thought?.currentValue);
  const choices = model?.options?.flatMap((group) => group.options ?? [group]) ?? result.models?.availableModels ?? [];
  return publicModels(choices.map((choice) => ({ id: choice.value ?? choice.modelId, name: choice.name,
    ...((choice.value ?? choice.modelId) === current ? metadata : {}) })));
}

async function connect(profile, sample) {
  const wire = new Wire(await ssh(profile, profile.nativeArgs, sample));
  try {
    wire.on('packet', (packet) => {
      if (packet.id === undefined || !packet.method) return;
      try {
        if (packet.method === 'session/request_permission') {
          wire.send({ id: packet.id, result: { outcome: { outcome: 'cancelled' } } });
        } else {
          wire.send({ id: packet.id, error: { code: -32601, message: 'Local client action denied.' } });
        }
      } catch {}
    });
    const init = await wire.request('initialize', { protocolVersion: 1, clientCapabilities: {},
      clientInfo: { name: 'cindy-remote-cli', version: '0.1.0' } }, 15000);
    if (init.protocolVersion !== 1) throw new Error('Remote CLI did not negotiate ACP v1.');
    if (profile.driver === 'grok' && init.authMethods?.some((option) => option.id === 'cached_token')) {
      await wire.request('authenticate', { methodId: 'cached_token', _meta: { headless: true } });
    }
    return { wire, init };
  } catch (error) { wire.close(); throw error; }
}

function setup(profile, init, sample, sessionId) {
  if (sample && !init.agentCapabilities?.mcpCapabilities?.http) {
    throw new Error('This CLI did not advertise MCP over HTTP.');
  }
  const mcpServers = sample ? [{ type: 'http', name: sample.name ?? 'cindy_sample', url: sample.url, headers: [] }] : [];
  return { cwd: profile.cwd, mcpServers, ...(sessionId ? { sessionId } : {}) };
}

async function antigravityUsage(profile) {
  const child = await ssh(profile, ['usage', '--json']);
  return new Promise((resolve) => {
    let output = '';
    const timer = setTimeout(() => child.kill(), 12000);
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 128000) child.kill();
    });
    child.once('error', () => { clearTimeout(timer); resolve(null); });
    child.once('close', (status) => {
      clearTimeout(timer);
      if (status !== 0) return resolve(null);
      try {
        const data = JSON.parse(output);
        const groups = data.status === 'SUCCESS' && data.command?.name === 'usage' && data.command?.data?.groups;
        if (!Array.isArray(groups)) return resolve(null);
        const windows = groups.flatMap((group) => {
          if (typeof group.name !== 'string' || !Array.isArray(group.buckets)) return [];
          return group.buckets.filter((item) => typeof item.name === 'string'
            && Number.isFinite(item.remaining_fraction) && item.remaining_fraction >= 0 && item.remaining_fraction <= 1)
            .map((item) => {
              const resetsAt = Date.parse(item.reset_time);
              return { label: (group.name + ' · ' + item.name).slice(0, 160),
                remainingPercent: item.disabled === true ? 0 : item.remaining_fraction * 100,
                ...(resetsAt > 0 ? { resetsAt } : {}) };
            });
        });
        resolve(windows.length ? { updatedAt: Date.now(), windows } : null);
      } catch { resolve(null); }
    });
    child.stdin.end();
  });
}

async function catalog(profile) {
  const { wire, init } = await connect(profile);
  try {
    const session = await wire.request('session/new', setup(profile, init, null));
    const usage = profile.driver === 'antigravity' && profile.stockAcp ? await antigravityUsage(profile).catch(() => null) : null;
    return { models: visibleModels(profile, modelOptions(session)), usage };
  } finally { wire.close(); }
}

async function start(profile, sample, notify) {
  const { wire, init } = await connect(profile, sample);
  let sessionId, options, thought, oldModel, models = [], output = '';
  wire.on('packet', (packet) => {
    const update = packet.method === 'session/update' && packet.params?.sessionId === sessionId && packet.params.update;
    if (!update) return;
    if (['agent_message_chunk', 'agent_thought_chunk'].includes(update.sessionUpdate) && typeof update.content?.text === 'string') {
      const chunk = { type: 'text', text: update.content.text };
      if (update.sessionUpdate === 'agent_message_chunk') output += chunk.text;
      notify(update.sessionUpdate, { content: chunk });
    }
    if (update.sessionUpdate === 'usage_update' && Number.isSafeInteger(update.used) && Number.isSafeInteger(update.size)) {
      notify('usage_update', { used: update.used, size: update.size });
    }
  });
  function apply(result) {
    if (result.configOptions) {
      options = modelOption(result);
      thought = thoughtOption(result);
    }
    if (result.models?.currentModelId) oldModel = result.models.currentModelId;
    const reported = modelOptions(result);
    if (reported.length) models = reported;
    return picker(visibleModels(profile, models), options?.currentValue ?? oldModel, thought?.currentValue);
  }
  async function setModel(value) {
    if (!safeId.test(value) || !visibleModels(profile, models).some((model) => model.id === value)) {
      throw new Error('Model is not enabled for this remote profile.');
    }
    if (options) {
      const result = await wire.request('session/set_config_option', { sessionId, configId: options.id, value });
      const selected = apply(result);
      if (options?.currentValue !== value) throw new Error('The remote CLI did not confirm the model selection.');
      return selected;
    }
    const result = await wire.request('session/set_model', { sessionId, modelId: value });
    oldModel = value;
    thought = undefined;
    models = models.map(({ id, name }) => ({ id, name }));
    return apply(result);
  }
  return {
    async open(previous) {
      const resume = init.agentCapabilities?.sessionCapabilities?.resume;
      const load = init.agentCapabilities?.loadSession;
      if (previous && !resume && !load) throw new Error('This CLI supports continuing while the chat is connected; it did not advertise reconnect.');
      const method = previous ? (resume ? 'session/resume' : 'session/load') : 'session/new';
      const result = await wire.request(method, setup(profile, init, sample, previous));
      sessionId = result.sessionId ?? previous;
      if (typeof sessionId !== 'string' || !sessionId) throw new Error('The CLI returned no session ID.');
      const pickerOptions = apply(result);
      const selected = pickerOptions[0]?.currentValue;
      const remoteModel = options?.currentValue ?? oldModel;
      return { remoteId: sessionId, options: profile.models.length && selected !== remoteModel
        ? await setModel(selected) : pickerOptions };
    },
    setModel,
    async setEffort(value) {
      const levels = thought?.options?.flatMap((group) => group.options ?? [group]);
      if (!levels?.some((option) => option.value === value)) throw new Error('Effort is unavailable for this ACP session.');
      const result = await wire.request('session/set_config_option', { sessionId, configId: thought.id, value });
      const selected = apply(result);
      if (thought?.currentValue !== value) throw new Error('The remote CLI did not confirm the effort selection.');
      return selected;
    },
    async prompt(text) {
      output = '';
      const response = await wire.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, null);
      return { stopReason: response.stopReason, usage: response.usage, output };
    },
    cancel() { wire.send({ method: 'session/cancel', params: { sessionId } }); },
    close() { wire.close(); },
  };
}

module.exports = { catalog, start };
