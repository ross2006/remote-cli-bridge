const readline = require('node:readline');
const { getProfile, listProfiles, harnesses, publicModels } = require('./profiles.cjs');
const { providers } = require('./session.cjs');
const { bindProfile, resolveProfile } = require('./accounts.cjs');
const { effortMetadata } = require('./wire.cjs');

const cache = new Map();
const logins = new Map();
const method = { id: 'remote-profile', label: 'Connect a remote profile', kind: 'secret', secretLabel: 'Local profile ID' };

function metadata(profile) {
  const previous = cache.get(profile.id);
  if (previous?.fingerprint === profile.fingerprint && Date.now() < previous.until) return previous.job;
  const entry = { fingerprint: profile.fingerprint, until: Date.now() + 120000 };
  entry.job = providers[profile.group].catalog(profile).catch((error) => {
    entry.until = Date.now() + 10000;
    throw error;
  });
  cache.set(profile.id, entry);
  return entry.job;
}

function catalog() {
  let profiles;
  let message = 'No valid remote profiles are configured for this connector.';
  try {
    profiles = listProfiles();
  } catch (error) {
    message = error.message;
    profiles = [];
  }
  return harnesses.map((id) => {
    const choices = profiles.filter((profile) => profile.group === id);
    if (!choices.length) return { id, available: false, reason: 'not-ready', message };
    const inventory = new Map();
    for (const profile of choices) {
      const cached = cache.get(profile.id);
      const available = cached?.fingerprint === profile.fingerprint && cached.models ? cached.models : profile.models;
      for (const model of available) {
        const previous = inventory.get(model.id);
        if (!previous) {
          inventory.set(model.id, model);
          continue;
        }
        // Cindy's harness catalog is shared across accounts. Session choices are validated again per account.
        const common = model.efforts?.filter((effort) => previous.efforts?.includes(effort));
        const preferred = model.defaultEffort === previous.defaultEffort ? model.defaultEffort : undefined;
        inventory.set(model.id, { id: model.id, name: model.name, ...effortMetadata(common, preferred) });
      }
    }
    const models = publicModels([...inventory.values()]);
    return { id, available: true, accounts: { methods: [method] }, ...(models.length ? { models } : {}),
      ...(choices.some((profile) => ['codex', 'antigravity'].includes(profile.driver)) ? { reportsUsage: true } : {}) };
  });
}

async function probe(profile) {
  const info = await metadata(profile);
  const cached = cache.get(profile.id);
  if (cached?.fingerprint === profile.fingerprint) cached.models = info.models;
  return info;
}

async function run(methodId, params = {}) {
  if (methodId === 'catalog') return catalog();
  const { harnessId, accountDir } = params ?? {};
  if (!harnesses.includes(harnessId)) throw new Error('Unknown connector.');
  if (methodId === 'accountLoginCancel') {
    const job = logins.get(accountDir);
    if (job) job.cancelled = true;
    return { ok: true };
  }
  if (methodId === 'accountLogin') {
    if (!accountDir || params.methodId !== method.id) return { ok: false, error: 'unsupported' };
    if (logins.has(accountDir)) return { ok: false, error: 'busy' };
    const job = { cancelled: false };
    logins.set(accountDir, job);
    try {
      const profile = getProfile(params.secret?.trim());
      if (profile.group !== harnessId) return { ok: false, error: 'invalid-secret' };
      await probe(profile);
      if (job.cancelled) return { ok: false, error: 'cancelled' };
      await bindProfile(harnessId, accountDir, profile.id);
      return { ok: true };
    } catch {
      return { ok: false, error: 'failed', message: 'Verify the profile ID, remote login and SSH routing.' };
    } finally { logins.delete(accountDir); }
  }
  if (methodId === 'accountStatus' || methodId === 'usage') {
    try {
      const profile = await resolveProfile(harnessId, accountDir);
      const { models, usage } = await probe(profile);
      if (methodId === 'usage') return usage;
      return { state: 'signed-in', identity: { name: profile.name }, fingerprint: profile.routeKey,
        ...(models.length ? { models: models.map((item) => item.id) } : {}) };
    } catch {
      return methodId === 'usage' ? null : { state: 'signed-out' };
    }
  }
  throw new Error('Unknown JSON-RPC method.');
}

function serve() {
  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (request?.id === undefined) return;
    const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...data }) + '\n');
    run(request.method, request.params).then((result) => send({ result }),
      () => send({ error: { code: -32601, message: 'Unknown JSON-RPC method.' } }));
  });
}

if (require.main === module || typeof globalThis.__CINDY_NODE__ !== 'undefined') serve();
module.exports = { run, serve };
