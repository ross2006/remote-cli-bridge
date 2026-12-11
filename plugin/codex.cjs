const { Wire, safeUsage, picker, effortMetadata } = require('./wire.cjs');
const { publicModels, ssh, visibleModels } = require('./profiles.cjs');

async function connect(profile, sample) {
  const args = [...profile.nativeArgs];
  if (sample) args.push('-c', 'mcp_servers.cindy_sample.url=' + JSON.stringify(sample.url));
  const wire = new Wire(await ssh(profile, args, sample), false);
  try {
    wire.on('packet', (packet) => {
      if (packet.id !== undefined && packet.method) {
        wire.send({ id: packet.id, error: { code: -32601, message: 'Client approval and local tools are disabled.' } });
      }
    });
    await wire.request('initialize', { clientInfo: { name: 'cindy_remote_cli', title: 'Cindy Remote CLI', version: '0.1.0' } });
    wire.send({ method: 'initialized' });
    return wire;
  } catch (error) { wire.close(); throw error; }
}

async function modelList(wire) {
  const result = await wire.request('model/list', { limit: 100, includeHidden: false });
  const list = (result.data ?? []).filter((item) => !item.hidden);
  return {
    models: publicModels(list.map((item) => ({ id: item.model ?? item.id, name: item.displayName,
      ...effortMetadata(item.supportedReasoningEfforts?.map?.((option) => option.reasoningEffort), item.defaultReasoningEffort) }))),
    preferred: list.find((item) => item.isDefault)?.model,
  };
}

function accountUsage(snapshot) {
  const entries = snapshot?.rateLimitsByLimitId;
  const all = entries && Object.keys(entries).length ? Object.values(entries) : [snapshot?.rateLimits];
  const windows = [];
  for (const group of all) {
    for (const key of ['primary', 'secondary']) {
      const item = group?.[key];
      if (!Number.isFinite(item?.usedPercent) || item.usedPercent < 0 || item.usedPercent > 100) continue;
      windows.push({ label: [group.limitName ?? group.limitId ?? 'Codex', item.windowDurationMins ? item.windowDurationMins + ' min' : key].join(' · '),
        remainingPercent: 100 - item.usedPercent,
        ...(Number.isSafeInteger(item.resetsAt) && item.resetsAt > 0 ? { resetsAt: item.resetsAt * 1000 } : {}) });
    }
  }
  return windows.length ? { updatedAt: Date.now(), windows } : null;
}

async function catalog(profile) {
  const wire = await connect(profile, null);
  try {
    const [model, account] = await Promise.all([
      modelList(wire), wire.request('account/rateLimits/read', {}).catch(() => null),
    ]);
    return { models: visibleModels(profile, model.models), usage: accountUsage(account) };
  } finally { wire.close(); }
}

async function start(profile, sample, notify) {
  const wire = await connect(profile, sample);
  let models, model, effort, remoteId, turn;
  function maybeResolve() {
    if (!turn?.id || !turn.completed || turn.completed.id !== turn.id) return;
    if (turn.completed.status === 'failed') turn.reject(new Error('The remote Codex turn failed.'));
    else turn.resolve({ stopReason: turn.completed.status === 'interrupted' ? 'cancelled' : 'end_turn',
      output: turn.text, usage: turn.usage });
  }
  wire.on('closed', (error) => turn?.reject(error));
  wire.on('packet', ({ method, params }) => {
    if (!turn || params?.threadId !== remoteId) return;
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      turn.text += params.delta;
      notify('agent_message_chunk', { content: { type: 'text', text: params.delta } });
    } else if (method === 'thread/tokenUsage/updated') {
      const usage = params.tokenUsage?.last;
      turn.usage = safeUsage(usage, [
        ['inputTokens', 'inputTokens'], ['outputTokens', 'outputTokens'], ['cachedReadTokens', 'cachedInputTokens'],
        ['cachedWriteTokens', 'cacheWriteInputTokens'], ['thoughtTokens', 'reasoningOutputTokens'],
      ]);
      const { total, modelContextWindow } = params.tokenUsage ?? {};
      if (Number.isSafeInteger(total?.totalTokens) && Number.isSafeInteger(modelContextWindow)) {
        notify('usage_update', { used: total.totalTokens, size: modelContextWindow });
      }
    } else if (method === 'turn/completed') {
      turn.completed = params.turn;
      maybeResolve();
    }
  });
  return {
    async open(previous) {
      const listing = await modelList(wire);
      models = visibleModels(profile, listing.models);
      const data = { cwd: profile.cwd, sandbox: 'read-only', approvalPolicy: 'never' };
      const result = await wire.request(previous ? 'thread/resume' : 'thread/start',
        previous ? { ...data, threadId: previous, excludeTurns: true } : data);
      remoteId = result.thread?.id;
      if (!remoteId) throw new Error('Codex returned no thread ID.');
      const options = picker(models, result.model ?? listing.preferred, result.reasoningEffort);
      model = options[0]?.currentValue;
      effort = options[1]?.currentValue;
      return { remoteId, options };
    },
    setModel(value) {
      if (!models.some((item) => item.id === value)) throw new Error('Model is unavailable on this host.');
      if (model !== value) effort = undefined;
      model = value;
      const options = picker(models, model, effort);
      effort = options[1]?.currentValue;
      return options;
    },
    setEffort(value) {
      if (!models.find((item) => item.id === model)?.efforts?.includes(value)) throw new Error('Effort is unavailable for this Codex model.');
      effort = value;
      return picker(models, model, effort);
    },
    async prompt(text) {
      let timer;
      try {
        return await new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            wire.close();
            reject(new Error('The remote Codex turn timed out.'));
          }, 180000);
          turn = { resolve, reject, text: '', usage: {}, cancelRequested: false };
          wire.request('turn/start', { threadId: remoteId, ...(model ? { model } : {}),
            ...(effort && effort !== 'auto' ? { effort } : {}),
            input: [{ type: 'text', text, text_elements: [] }] }).then((reply) => {
            if (!turn) return;
            turn.id = reply.turn?.id;
            if (!turn.id) turn.reject(new Error('Codex returned no turn ID.'));
            else if (turn.cancelRequested) wire.request('turn/interrupt', { threadId: remoteId, turnId: turn.id }).catch(() => wire.close());
            maybeResolve();
          }, reject);
        });
      } finally { clearTimeout(timer); turn = null; }
    },
    async cancel() {
      if (!turn) return;
      turn.cancelRequested = true;
      if (turn.id) await wire.request('turn/interrupt', { threadId: remoteId, turnId: turn.id });
    },
    close() { wire.close(); },
  };
}

module.exports = { start, catalog, accountUsage };
