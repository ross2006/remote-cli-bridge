const crypto = require('node:crypto');
const readline = require('node:readline');
const { picker, safeUsage } = require('./wire.cjs');
const { ssh } = require('./profiles.cjs');

async function catalog(profile) {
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
  return { version, models: profile.models, usage: null };
}

async function start(profile, sample, notify) {
  let remoteId, model = profile.models[0]?.id, used = false, child, cancelled = false;
  return {
    open(previous) {
      used = Boolean(previous);
      remoteId = previous ?? crypto.randomUUID();
      return { remoteId, options: picker(profile.models, model) };
    },
    setModel(value) {
      if (!profile.models.some((option) => option.id === value)) throw new Error('Model is unavailable in the Claude profile.');
      model = value;
      return picker(profile.models, model);
    },
    async prompt(text) {
      cancelled = false;
      const args = ['--bare', '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
        '--strict-mcp-config', '--tools', '', ...(model ? ['--model', model] : []),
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
