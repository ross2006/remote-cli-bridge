const crypto = require('node:crypto');
const http = require('node:http');
const { redact } = require('./wire.cjs');

const kinds = { Bash: 'execute', BashOutput: 'read', KillShell: 'execute', Read: 'read',
  Write: 'edit', Edit: 'edit', NotebookEdit: 'edit' };

// Only the Cindy task host gets the tunnel token. Never pass it in SSH arguments or session state.
async function controller(servers) {
  const endpoints = servers?.filter((item) => item?.name === 'cindy_exec');
  if (endpoints?.length !== 1) throw new Error('This task requires the Cindy file and command executor.');
  const endpoint = endpoints[0];
  const url = new URL(endpoint.url);
  const headers = endpoint.headers?.filter((h) => h.name?.toLowerCase() === 'authorization');
  const auth = headers?.[0]?.value;
  if (endpoint.type !== 'http' || url.protocol !== 'http:' || url.hostname !== '127.0.0.1'
    || !url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/mcp/cindy_exec'
    || headers?.length !== 1 || typeof auth !== 'string' || !/^Bearer [!-~]+$/.test(auth)) {
    throw new Error('Invalid Cindy task endpoint.');
  }
  function clean(value) {
    if (typeof value === 'string') return redact(value.replaceAll(auth.slice(7), '[credential omitted]'));
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), clean(v)]));
    return value;
  }
  async function rpc(method, params, signal = AbortSignal.timeout(15000)) {
    const id = method.startsWith('notifications/') ? undefined : crypto.randomUUID();
    // Keep controller credentials on loopback even when a global HTTP proxy is active.
    const response = await new Promise((resolve, reject) => {
      const req = http.request(url, { method: 'POST', signal, agent: false,
        headers: { Authorization: auth, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-06-18' } }, resolve);
      req.once('error', reject);
      req.end(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new Error('Cindy task connection failed.');
    }
    if (!id) { response.destroy(); return; }
    response.setEncoding('utf8');
    let reply;
    if (response.headers['content-type']?.startsWith('text/event-stream')) {
      let buffer = '';
      for await (const chunk of response) {
        buffer += chunk;
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:') || !line.slice(5).trim()) continue;
          const data = JSON.parse(line.slice(5));
          if (data.id === id) { reply = data; break; }
        }
        if (reply) break;
      }
    } else {
      let body = '';
      for await (const chunk of response) body += chunk;
      reply = JSON.parse(body);
    }
    if (reply?.id !== id || !reply.result) throw new Error('The task computer rejected the operation.');
    return reply.result;
  }
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'remote-cli-bridge', version: require('./ghost.json').version } });
  if (init.serverInfo?.name !== 'cindy_exec') throw new Error('Unexpected controller identity.');
  await rpc('notifications/initialized', {});
  const list = await rpc('tools/list', {});
  const tools = list.tools.filter((item) => Object.hasOwn(kinds, item.name) && item.inputSchema)
    .map(({ name, description, inputSchema }) => clean({ name, description, inputSchema }));
  if (!tools.length) throw new Error('No workspace tools available on the task computer.');
  return { name: 'cindy_exec', controller: true, tools, clean,
    async call(name, args, signal) {
      const result = await rpc('tools/call', { name, arguments: args }, signal);
      const content = result.content?.filter((item) => item.type === 'text' && typeof item.text === 'string')
        .map((item) => ({ type: 'text', text: clean(item.text) }));
      if (!content?.length) throw new Error('Expected a text response from the task computer.');
      return { content, isError: Boolean(result.isError) };
    } };
}

module.exports = { controller, kinds };
