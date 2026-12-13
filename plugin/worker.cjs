const readline = require('node:readline');
const { getProfile, listProfiles, harnessId: engineId, publicModels } = require('./profiles.cjs');
const { providers } = require('./session.cjs');
const { bindProfile, resolveProfile, bindingPath } = require('./accounts.cjs');
const { setupLogin } = require('./setup-login.cjs');
const { effortMetadata } = require('./wire.cjs');
const { connections } = require('./connections.cjs');

const cache = new Map();
const logins = new Map();
const method = { id: 'remote-profile', label: 'Connect a remote profile', kind: 'secret', secretLabel: 'Local profile ID' };
const setup = { id: 'ssh-account', label: '添加 SSH 账号', kind: 'browser' };
const labels = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', antigravity: 'Antigravity',
  grok: 'Grok Build', kimi: 'Kimi', qwen: 'Qwen', minimax: 'MiniMax', deepseek: 'DeepSeek', codebuddy: 'CodeBuddy', acp: 'ACP' };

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

function catalog(includeSetup) {
  let profiles;
  let message = 'Open plugin → 新增连接 · Add connection';
  try {
    profiles = listProfiles();
  } catch (error) {
    if (!error.noConfig) {
      message = 'Open plugin → ' + error.message;
      return [{ id: engineId, available: false, reason: 'not-ready', message }];
    }
    profiles = [];
  }
  // Cindy drops all account controls on unavailable engines. Keep the setup method
  // available independently of the profile-only inventory and do not invent models.
  if (includeSetup && process.platform === 'darwin') {
    const entry = profiles.length ? inventoryFor(profiles) : { id: engineId, available: true };
    return [{ ...entry, accounts: { methods: [setup] } }];
  }
  if (!profiles.length) return [{ id: engineId, available: false, reason: 'not-ready', message }];
  return [inventoryFor(profiles)];
}

function inventoryFor(choices) {
  const inventory = new Map();
  const lists = choices.map((profile) => {
    const cached = cache.get(profile.id);
    return cached?.fingerprint === profile.fingerprint && cached.models ? cached.models : profile.models;
  });
  // Interleave lists so one large catalog cannot hide every other account.
  for (let i = 0; i < Math.max(...lists.map((list) => list.length)); i++) {
    for (const list of lists) {
      const model = list[i];
      if (!model) continue;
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
  return { id: engineId, available: true, accounts: { methods: [method] }, ...(models.length ? { models } : {}),
    remoteWorkspace: choices.some((profile) => profile.driver === 'claude'),
    reportsUsage: choices.some((profile) => ['codex', 'claude', 'antigravity'].includes(profile.driver)) };
}

async function probe(profile) {
  const info = await metadata(profile);
  const cached = cache.get(profile.id);
  if (cached?.fingerprint === profile.fingerprint) cached.models = info.models;
  return info;
}

async function run(methodId, params = {}) {
  if (methodId === 'catalog') return catalog(params?.includeSetup === true);
  if (methodId === 'connections') return connections(params, async (profile) => {
    cache.delete(profile.id);
    return probe(profile);
  });
  const { harnessId, accountDir } = params ?? {};
  if (harnessId !== engineId) throw new Error('Unknown connector.');
  if (methodId === 'accountLoginCancel') {
    const job = logins.get(accountDir);
    job?.abort();
    return { ok: true };
  }
  if (methodId === 'accountLogin') {
    if (!accountDir || ![setup.id, method.id].includes(params.methodId)) return { ok: false, error: 'unsupported' };
    if (logins.has(accountDir)) return { ok: false, error: 'busy' };
    const job = new AbortController();
    logins.set(accountDir, job);
    try {
      if (params.methodId === setup.id) {
        bindingPath(harnessId, accountDir);
        return await setupLogin({
          signal: job.signal,
          probe: async (profile) => { cache.delete(profile.id); return probe(profile); },
          bind: (id, fingerprint) => bindProfile(harnessId, accountDir, id, fingerprint),
        });
      }
      const profile = getProfile(params.secret?.trim());
      await probe(profile);
      if (job.signal.aborted) return { ok: false, error: 'cancelled' };
      await bindProfile(harnessId, accountDir, profile.id, profile.fingerprint);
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
      return { state: 'signed-in', identity: { name: profile.name,
        detail: labels[profile.driver] + ' · SSH' + (profile.workspacePort ? ' · Mac 项目' : '') }, fingerprint: profile.routeKey,
        ...(models.length ? { models: models.map((item) => item.id) } : {}) };
    } catch (error) {
      if (methodId === 'usage') return null;
      if (error.unbound || error.authRequired || (!accountDir && error.noConfig)) return { state: 'signed-out' };
      throw new Error('Account status unavailable. Check the connection and profile binding.');
    }
  }
  throw new Error('Unknown JSON-RPC method.');
}

function serve() {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('close', () => { for (const job of logins.values()) job.abort(); });
  input.on('line', (line) => {
    let request;
    try { request = JSON.parse(line); } catch { return; }
    if (request?.id === undefined) return;
    const send = (data) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...data }) + '\n');
    run(request.method, request.params).then((result) => send({ result }),
      () => send({ error: { code: -32603, message: 'Remote CLI request failed. Check the connection and profile binding.' } }));
  });
}

if (require.main === module || typeof globalThis.__CINDY_NODE__ !== 'undefined') serve();
module.exports = { run, serve };
