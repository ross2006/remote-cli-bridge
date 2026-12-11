const readline = require('node:readline');
const { getProfile, presets } = require('./profiles.cjs');
const { providers } = require('./session.cjs');

const cache = new Map();
function metadata(id) {
  const profile = getProfile(id);
  const previous = cache.get(id);
  if (previous?.fingerprint === profile.fingerprint && Date.now() < previous.until) return previous.job;
  const entry = { fingerprint: profile.fingerprint, until: Date.now() + 120000 };
  entry.job = providers[id].catalog(profile).catch((error) => {
    entry.until = Date.now() + 10000;
    throw error;
  });
  cache.set(id, entry);
  return entry.job;
}
async function status(id) {
  try {
    const { models, usage, version } = await metadata(id);
    return { id, available: true, ...(models.length ? { models } : {}), ...(version ? { version } : {}),
      ...(usage ? { reportsUsage: true } : {}) };
  } catch (error) {
    return { id, available: false, reason: 'not-ready', message: error?.code ? 'Local connector I/O failed.' :
      String(error?.message ?? 'Profile is unavailable.').slice(0, 200) };
  }
}
async function run(method, params) {
  if (method === 'catalog') return Promise.all(Object.keys(presets).map(status));
  if (method === 'usage' && Object.hasOwn(presets, params?.harnessId)) {
    try { return (await metadata(params.harnessId)).usage; } catch { return null; }
  }
  throw new Error('Unknown JSON-RPC method.');
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
  let request;
  try { request = JSON.parse(line); } catch { return; }
  if (request?.id === undefined) return;
  const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...data }) + '\n');
  run(request.method, request.params).then((result) => send({ result }),
    () => send({ error: { code: -32601, message: 'Unknown JSON-RPC method.' } }));
});
