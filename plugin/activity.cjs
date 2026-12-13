const { performance } = require('node:perf_hooks');
const { redact } = require('./wire.cjs');

// Only display copies are shortened. Never modify the tool arguments for approval,
// the command passed to the runner, or the MCP reply received by the CLI.
function clean(text, limit = 12000, filter = redact) {
  const sensitive = /\b(?:authorization|cookie|set-cookie|(?:[\w-]+_)?(?:token|password|secret|api[_-]?key|private[_-]?key)|proxycommand|dns|nameserver|timezone|tz)["']?\s*[:= ]|\b(?:bearer\s+|sk-[\w-]{10,}|gh[pousr]_[\w-]+|github_pat_|AKIA[A-Z0-9]{16})|:\/\/[^\s/]+@|(?:^|\s)--(?:password|token|secret|api-key)\b|\.ssh\//i;
  const value = filter(text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[credential omitted]')
    .split('\n').map(line => {
      const index = line.search(sensitive);
      return index < 0 ? line : line.slice(0, index ? line.lastIndexOf(';', index - 1) + 1 : 0) + '[sensitive line omitted]';
    }).join('\n'));
  return value.length <= limit ? value : value.slice(0, limit / 2) + '\n… [preview shortened] …\n' + value.slice(-limit / 2);
}

function activity(notify, card, signal, filter = redact) {
  const { toolCallId } = card;
  const rawInput = Object.fromEntries(Object.entries(card.rawInput)
    .map(([key, value]) => {
      const display = typeof value === 'object' ? JSON.stringify(value) : value;
      return [clean(key, 100, filter), typeof display === 'string' ? clean(display, 6000, filter) : display];
    }));
  const job = toolCallId.slice(0, 8);
  const elapsed = () => ((performance.now() - start) / 1000).toFixed(1) + 's';
  let start = performance.now(), settled = false, timer;
  notify('tool_call', { ...card, rawInput: { ...rawInput, job } });
  function running(preview) {
    if (settled || timer) return;
    start = performance.now();
    function progress() {
      const lines = preview?.() || '';
      const latest = lines && clean(lines, 12000, filter).slice(-1200);
      notify('tool_call_update', { toolCallId, status: 'in_progress',
        rawInput: { ...rawInput, job, elapsed: elapsed(), ...(latest ? { latest_output: latest } : {}) } });
    }
    progress();
    timer = setInterval(progress, 5000);
    timer.unref();
  }
  function finish(result) {
    if (settled) return;
    settled = true;
    clearInterval(timer);
    signal?.removeEventListener('abort', abort);
    let failed = Boolean(result.isError);
    let label = elapsed();
    let output = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
    // Interpret the exit envelope only for the built-in runner. A file can
    // contain arbitrary JSON and must not be able to spoof tool status.
    if (card.name === 'mcp:workspace:Bash') {
      let data;
      try { data = JSON.parse(output); } catch {}
      if (data && typeof data === 'object' && Object.hasOwn(data, 'exit_code')) {
        failed ||= data.exit_code !== 0;
        label = 'Exit ' + (data.exit_code ?? 'signal') + ' · ' + label + (data.truncated ? ' · truncated' : '');
        output = data.output;
      }
    }
    const text = (failed ? 'Failed' : 'Completed') + ' · ' + label + '\n' + clean(output || '(no output)', 12000, filter);
    notify('tool_call_update', { toolCallId, status: failed ? 'failed' : 'completed',
      content: [{ type: 'content', content: { type: 'text', text } }] });
  }
  function abort() { finish({ isError: true, content: [{ type: 'text', text: 'Task stopped before completion.' }] }); }
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return { running, finish, job };
}

module.exports = { activity, clean };
