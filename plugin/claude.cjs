const crypto = require('node:crypto');
const readline = require('node:readline');
const { picker, safeUsage, effortMetadata, LoginRequired } = require('./wire.cjs');
const { ssh } = require('./profiles.cjs');

function authFlags(profile) {
  return profile.claudeAuth === 'existing' ? ['--setting-sources', ''] : ['--bare'];
}

function quota(data) {
  if (!Array.isArray(data?.rate_limits?.limits)) return null;
  const windows = [];
  for (const limit of data.rate_limits.limits) {
    const percent = limit?.percent_precise ?? limit?.percent;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    const label = [...new Set([limit.kind, limit.scope, limit.group].filter(Boolean))].join(' · ').slice(0, 120);
    if (!label) continue;
    const reset = limit.resets_at;
    const resetsAt = typeof reset === 'string' && !/^\d+$/.test(reset)
      ? Date.parse(reset) : Math.round(reset < 1e11 ? reset * 1000 : reset);
    windows.push({ label, remainingPercent: Math.round((100 - percent) * 10) / 10,
      ...(Number.isSafeInteger(resetsAt) && resetsAt > 0 ? { resetsAt } : {}) });
  }
  return windows.length ? { updatedAt: Date.now(), windows: windows.slice(0, 8) } : null;
}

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
  const child = await ssh(profile, [...authFlags(profile), '-p', '--input-format', 'stream-json', '--output-format',
    'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--tools', '']);
  const replies = new Map();
  const io = readline.createInterface({ input: child.stdout });
  io.on('line', (line) => {
    if (line.length > 2_000_000) return;
    try {
      const packet = JSON.parse(line);
      const response = packet?.type === 'control_response' && packet.response;
      if (packet.error === 'authentication_failed') replies.set('authFailed', true);
      if (response?.subtype === 'success' && ['models', 'settings', 'quota'].includes(response.request_id)) {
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
      child.stdin.end([['models', 'initialize'], ['settings', 'get_settings'], ['quota', 'get_usage']].map(([request_id, subtype]) =>
        JSON.stringify({ type: 'control_request', request_id, request: { subtype,
          ...(subtype === 'get_usage' ? { skip_behaviors: true } : {}) } })).join('\n') + '\n');
    });
    if (replies.get('authFailed')) throw new LoginRequired();
    const result = replies.get('models');
    if (exit !== 0 || !Array.isArray(result?.models)) return null;
    const preferred = replies.get('settings')?.applied?.effort;
    const models = profile.models.map((model) => {
      const reported = result.models.find((item) => item?.value === model.id)
        ?? result.models.find((item) => item?.resolvedModel === model.id);
      return reported?.supportsEffort === true
        ? { ...model, ...effortMetadata(reported.supportedEffortLevels, preferred) } : model;
    });
    return { version: result.claude_code_version, models, usage: quota(replies.get('quota')) };
  } finally { io.close(); }
}

async function catalog(profile) {
  const metadata = await probe(profile);
  return metadata ?? { version: await versionOf(profile), models: profile.models, usage: null };
}

// A request for a disabled native tool may appear in the model stream even
// when the CLI never exposed it. Never dispatch or replay these requests.
const hostFiles = new Set(['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'MultiEdit',
  'NotebookEdit', 'Glob', 'Grep', 'LS', 'PowerShell', 'EnterWorktree', 'ExitWorktree']);

function missingTool(part, name) {
  const value = part.content;
  const text = Array.isArray(value) && value.length === 1 && value[0]?.type === 'text' ? value[0].text : value;
  if (part.is_error !== true || typeof text !== 'string') return false;
  const match = /^(?:<tool_use_error>)?(?:Error: )?No such tool available: (\w+)(?:\.|<\/tool_use_error>|$)/.exec(text.trim());
  return match?.[1] === name;
}

function controllerGuard(tools, notify) {
  const pending = new Map();
  const seen = new Set();
  let initialized = false;
  return {
    check(packet) {
      if (packet?.type === 'system' && packet.subtype === 'init') {
        if (!Array.isArray(packet.tools) || packet.tools.some(name => !tools.includes(name))) return false;
        initialized = true;
      }
      const parts = packet?.message?.content;
      if (!Array.isArray(parts)) return true;
      for (const part of parts) {
        if (part?.type === 'tool_use') {
          const { id, name } = part;
          if (typeof id !== 'string' || !id || seen.has(id)) return false;
          seen.add(id);
          if (tools.includes(name)) continue;
          if (!initialized || packet.type !== 'assistant' || !hostFiles.has(name)) return false;
          pending.set(id, name);
        } else if (part?.type === 'tool_result' && pending.has(part.tool_use_id)) {
          const name = pending.get(part.tool_use_id);
          if (packet.type !== 'user' || !missingTool(part, name)) return false;
          pending.delete(part.tool_use_id);
          const toolCallId = crypto.randomUUID();
          notify('tool_call', { toolCallId, title: 'Remote ' + name, kind: 'other',
            status: 'in_progress', rawInput: { tool: name } });
          notify('tool_call_update', { toolCallId, status: 'failed', content: [
            { type: 'content', content: { type: 'text',
              text: 'Remote ' + name + ' was unavailable and did not run. The Cindy workspace is still connected.' } },
          ] });
        }
      }
      return true;
    },
    unresolved: () => pending.size !== 0,
  };
}

async function start(profile, sample, notify) {
  let remoteId, models, model = profile.models[0]?.id, effort, used = false, child, cancelled = false;
  return {
    async open(previous) {
      models = (await probe(profile))?.models ?? profile.models;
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
      const args = [...authFlags(profile), '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--strict-mcp-config', '--tools', '', ...(model ? ['--model', model] : []),
        ...(effort && effort !== 'auto' ? ['--effort', effort] : []),
        used ? '--resume' : '--session-id', remoteId];
      const tools = sample?.tools?.map((tool) => 'mcp__' + sample.name + '__' + tool.name);
      if (sample) args.push('--mcp-config', JSON.stringify({ mcpServers: {
        [sample.name ?? 'cindy_sample']: { type: 'http', url: sample.url },
      } }), '--allowedTools', tools?.join(',') ?? 'mcp__cindy_sample__run_sample_analysis');
      const guard = sample?.controller ? controllerGuard(tools, notify) : null;
      if (guard) args.push('--disable-slash-commands', '--append-system-prompt',
        'Native shell and file tools are unavailable. Use only the supplied cindy_exec tools for workspace operations. ' +
        'If a native tool is missing, check existing outputs before continuing with an available workspace tool. Respect permission denials.');
      child = await ssh(profile, args, sample);
      if (cancelled) child.kill();
      let accumulated = '';
      let result;
      let failure;
      const io = readline.createInterface({ input: child.stdout });
      const chunk = (value) => {
        accumulated += value;
        notify('agent_message_chunk', { content: { type: 'text', text: value } });
      };
      io.on('line', (line) => {
        if (failure || cancelled) return;
        let data;
        try { data = JSON.parse(line); } catch { return; }
        if (data?.error === 'authentication_failed') failure = new LoginRequired();
        if (guard && !guard.check(data)) {
          failure = new Error('The CLI did not isolate controller tools. Remote task stopped.');
          child?.kill();
          return;
        }
        if (data?.type === 'stream_event' && data.event?.delta?.type === 'text_delta') chunk(data.event.delta.text ?? '');
        if (data?.type === 'result') result = data;
      });
      const status = await new Promise((resolve) => {
        child.on('close', resolve);
        child.on('error', () => resolve(-1));
        child.stdin.end(text + '\n');
      }).finally(() => { child = null; io.close(); });
      if (cancelled) return { stopReason: 'cancelled' };
      if (failure) throw failure;
      if (status === 91) throw new Error('SSH peer verification failed.');
      if (status === 255) throw new Error('SSH connection or loopback forwarding failed.');
      if (guard?.unresolved()) throw new Error('Missing confirmation that the host tool was unavailable. Check saved files before continuing.');
      if (result?.subtype === 'error_max_turns') throw new Error('The remote CLI reported a turn limit. Check existing outputs before continuing.');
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
    close() { cancelled = true; child?.kill(); },
  };
}

module.exports = { catalog, start, quota };
