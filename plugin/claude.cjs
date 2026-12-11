const crypto = require('node:crypto');
const readline = require('node:readline');
const { picker, safeUsage, effortMetadata } = require('./wire.cjs');
const { ssh } = require('./profiles.cjs');

async function versionOf(profile) {
  const child = await ssh(profile, ['--version']);
  const version = await new Promise((resolve, reject) => {
    let output = '';
    const timeout = setTimeout(() => child.kill(), 12000);
    child.stdout.on('data', (chunk) => { if (output.length < 1000) output += chunk; });
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (code === 0) resolve(/\b\d+\.\d+\.\d+(?:-[\w.-]+)?\b/.exec(output)?.[0]);
      else reject(new Error('Cannot start the remote Claude CLI over SSH.'));
    });
  });
  return version;
}

async function probe(profile) {
  const child = await ssh(profile, ['--bare', '-p', '--input-format', 'stream-json', '--output-format',
    'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '']);
  const replies = new Map();
  const io = readline.createInterface({ input: child.stdout });
  io.on('line', (line) => {
    if (line.length > 2_000_000) return;
    try {
      const packet = JSON.parse(line);
      const response = packet?.type === 'control_response' && packet.response;
      if (response?.subtype === 'success' && ['models', 'settings'].includes(response.request_id)) {
        replies.set(response.request_id, response.response);
      }
    } catch {}
  });
  try {
    const exit = await new Promise((resolve) => {
      const timer = setTimeout(() => child.kill(), 15000);
      const done = (status) => { clearTimeout(timer); resolve(status); };
      child.once('close', done);
      child.once('error', () => done(-1));
      child.stdin.end([['models', 'initialize'], ['settings', 'get_settings']].map(([request_id, subtype]) =>
        JSON.stringify({ type: 'control_request', request_id, request: { subtype } })).join('\n') + '\n');
    });
    const result = replies.get('models');
    if (exit !== 0 || !Array.isArray(result?.models)) return null;
    const preferred = replies.get('settings')?.applied?.effort;
    const models = profile.models.map((model) => {
      const reported = result.models.find((item) => item?.value === model.id)
        ?? result.models.find((item) => item?.resolvedModel === model.id);
      return reported?.supportsEffort === true
        ? { ...model, ...effortMetadata(reported.supportedEffortLevels, preferred) } : model;
    });
    return { version: result.claude_code_version, models, usage: null };
  } finally { io.close(); }
}

async function catalog(profile) {
  const metadata = await probe(profile).catch(() => null);
  return metadata ?? { version: await versionOf(profile), models: profile.models, usage: null };
}

async function start(profile, sample, notify) {
  let remoteId, models, model = profile.models[0]?.id, effort, used = false, child, cancelled = false;
  return {
    async open(previous) {
      models = (await probe(profile).catch(() => null))?.models ?? profile.models;
      used = Boolean(previous);
      remoteId = previous ?? crypto.randomUUID();
      const options = picker(models, model);
      effort = options[1]?.currentValue;
      return { remoteId, options };
    },
    setModel(value) {
      if (!models.some((option) => option.id === value)) throw new Error('Model is unavailable in the Claude profile.');
      if (model !== value) effort = undefined;
      model = value;
      const options = picker(models, model, effort);
      effort = options[1]?.currentValue;
      return options;
    },
    setEffort(value) {
      if (!models.find((item) => item.id === model)?.efforts?.includes(value)) throw new Error('Effort is unavailable for this Claude model.');
      effort = value;
      return picker(models, model, effort);
    },
    async prompt(text) {
      cancelled = false;
      const args = ['--bare', '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--strict-mcp-config', '--tools', '', ...(model ? ['--model', model] : []),
        ...(effort && effort !== 'auto' ? ['--effort', effort] : []),
        used ? '--resume' : '--session-id', remoteId];
      if (sample) args.push('--mcp-config', JSON.stringify({ mcpServers: {
        cindy_sample: { type: 'http', url: sample.url },
      } }), '--allowedTools', 'mcp__cindy_sample__run_sample_analysis');
      child = await ssh(profile, args, sample);
      if (cancelled) child.kill();
      let accumulated = '';
      let result;
      const timer = setTimeout(() => child?.kill(), 180000);
      const io = readline.createInterface({ input: child.stdout });
      const chunk = (value) => {
        accumulated += value;
        notify('agent_message_chunk', { content: { type: 'text', text: value } });
      };
      io.on('line', (line) => {
        let data;
        try { data = JSON.parse(line); } catch { return; }
        if (data?.type === 'stream_event' && data.event?.delta?.type === 'text_delta') chunk(data.event.delta.text ?? '');
        if (data?.type === 'result') result = data;
      });
      const status = await new Promise((resolve) => {
        child.on('close', resolve);
        child.on('error', () => resolve(-1));
        child.stdin.end(text + '\n');
      }).finally(() => { clearTimeout(timer); child = null; io.close(); });
      if (cancelled) return { stopReason: 'cancelled' };
      if (status !== 0 || !result || result.is_error) {
        throw new Error('Claude did not complete. Check SSH, the remote auth configuration and Claude version.');
      }
      used = true;
      if (!accumulated) chunk(result.result ?? '');
      const usage = safeUsage(result.usage, [
        ['inputTokens', 'input_tokens'], ['outputTokens', 'output_tokens'],
        ['cachedReadTokens', 'cache_read_input_tokens'], ['cachedWriteTokens', 'cache_creation_input_tokens'],
      ]);
      return { stopReason: 'end_turn', output: accumulated, usage };
    },
    cancel() { cancelled = true; child?.kill(); },
    close() { child?.kill(); },
  };
}

module.exports = { catalog, start };
