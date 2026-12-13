const { activity } = require('./activity.cjs');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const { base } = require('./profiles.cjs');

async function toolServer(remotePort, tools, call) {
  if (!remotePort) return null;
  const token = crypto.randomBytes(24).toString('hex');
  const route = '/mcp/' + token;
  const url = 'http://127.0.0.1:' + remotePort + route;
  const server = http.createServer(async (req, res) => {
    if (req.headers.origin !== undefined) { res.writeHead(403).end(); return; }
    if (req.url !== route) { res.writeHead(404).end(); return; }
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    req.setEncoding('utf8');
    let raw = '';
    try {
      for await (const part of req) {
        raw += part;
        if (raw.length > 4 * 1024 * 1024) { res.writeHead(413).end(); return; }
      }
      const { id, method, params } = JSON.parse(raw);
      if (id === undefined) { res.writeHead(202).end(); return; }
      const send = (data) => res.writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, ...data }));
      if (method === 'initialize') {
        const versions = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
        const version = versions.includes(params?.protocolVersion) ? params.protocolVersion : '2025-03-26';
        return send({ result: { protocolVersion: version, serverInfo: { name: 'remote-cli-bridge', version: require('./ghost.json').version },
          capabilities: { tools: {} } } });
      }
      if (method === 'ping') return send({ result: {} });
      if (method === 'tools/list') return send({ result: { tools } });
      if (method !== 'tools/call' || !tools.some((tool) => tool.name === params?.name)) {
        return send({ error: { code: -32601, message: 'Unsupported tool method.' } });
      }
      await call(params.name, params.arguments ?? {}, send);
    } catch {
      if (!res.headersSent) res.writeHead(400).end();
    }
  });
  server.requestTimeout = 10000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { url, localPort: server.address().port, remotePort, close: () => { server.close(); server.closeAllConnections(); } };
}

async function sampleServer(remotePort, notify = () => {}) {
  if (!remotePort) return null;
  const tool = {
    name: 'run_sample_analysis', description: 'Analyze the built-in synthetic group scores and save a summary on the Cindy computer.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
  let resultDirectory, permitted = true;
  const service = await toolServer(remotePort, [tool], async (name, args, send) => {
    if (!permitted) return send({ error: { code: -32602, message: 'Demo disabled. Request /sample explicitly.' } });
    if (Object.keys(args).length) {
      return send({ error: { code: -32602, message: 'This tool accepts no arguments.' } });
    }
    const display = activity(notify, { toolCallId: crypto.randomUUID(), title: 'Sample analysis',
      kind: 'execute', status: 'in_progress', rawInput: { dataset: 'synthetic-group-scores' } });
    try {
      const scores = { A: [8, 9, 10, 11, 12], B: [12, 13, 14, 15, 16] };
      const groups = Object.fromEntries(Object.entries(scores).map(([group, values]) =>
        [group, { count: values.length, mean: values.reduce((sum, value) => sum + value, 0) / values.length }]));
      const summary = { dataset: 'synthetic-group-scores', groups, mean_difference_b_minus_a: groups.B.mean - groups.A.mean };
      const run = crypto.randomUUID();
      const target = path.join(base, 'results', run);
      await fs.mkdir(target, { recursive: true, mode: 0o700 });
      await fs.writeFile(path.join(target, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      resultDirectory = target;
      const result = { content: [{ type: 'text', text: JSON.stringify({ ...summary, saved: run + '/summary.json' }, null, 2) }] };
      display.finish(result);
      send({ result });
    } catch (error) {
      display.finish({ isError: true, content: [{ type: 'text', text: 'Could not save the sample.' }] });
      throw error;
    }
  });
  return { ...service,
    begin(text) { permitted = /^\/sample(?:\s|$)/i.test(text.trim()); },
    stop() { permitted = false; resultDirectory = undefined; },
    async save(interpretation, usage) {
      const target = resultDirectory;
      resultDirectory = undefined;
      if (!target) return;
      if (interpretation) await fs.writeFile(path.join(target, 'interpretation.md'), interpretation + '\n', { mode: 0o600 });
      if (Object.keys(usage ?? {}).length) {
        await fs.writeFile(path.join(target, 'usage.json'), JSON.stringify(usage, null, 2) + '\n', { mode: 0o600 });
      }
    },
  };
}

module.exports = { sampleServer, toolServer };
