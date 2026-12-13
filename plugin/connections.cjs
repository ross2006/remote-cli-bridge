const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { base, getProfile, profileId, readConfig } = require('./profiles.cjs');
const file = path.join(base, 'profiles.json');

class InputError extends Error {}
function requireInput(condition, message) {
  if (!condition) throw new InputError(message);
}
function load() {
  let config = { version: 2, profiles: {} };
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (stat) {
    requireInput(stat.isFile(), '请检查本机配置文件，无法编辑链接或目录。');
    config = readConfig();
  }
  const revision = crypto.createHash('sha256').update(JSON.stringify(config)).digest('hex');
  return { config, revision };
}

// Return presentation fields only. The editor never needs a copy of a stored address or key path.
function summary({ config, revision }) {
  const items = Object.entries(config.profiles).map(([id, record]) => {
    const driver = config.version === 1 ? id : record?.driver;
    const item = { id, driver, name: record?.name || id };
    try {
      const p = getProfile(id, config);
      return { ...item, editable: config.version === 2 && !record.direct && !record.samplePort,
        port: p.sshPort, proxyPort: p.proxy?.port, workspacePort: p.workspacePort, samplePort: p.samplePort,
        claudeAuth: p.claudeAuth, models: record.models?.map((m) => m.id) };
    } catch { return { ...item, editable: false }; }
  });
  return { ok: true, revision, items, legacy: config.version === 1 };
}

function commit(config, revision) {
  const body = JSON.stringify(config, null, 2) + '\n';
  requireInput(Buffer.byteLength(body) <= 65536, '配置超过 64 KB，请精简模型列表。');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  requireInput(fs.lstatSync(base).isDirectory(), '请使用本机配置目录。');
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  const lock = file + '.lock';
  const fd = fs.openSync(lock, 'wx', 0o600);
  try {
    requireInput(load().revision === revision, '设置已变更，请刷新后重试。');
    fs.writeFileSync(temp, body, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    fs.rmSync(lock, { force: true });
  }
}

function draft(data, prior) {
  requireInput(!/PRIVATE KEY|-----BEGIN|Bearer\s|(?:api[_-]?key|access[_-]?token)\s*[=:]/i.test(JSON.stringify(data)),
    '请勿输入凭证或私钥内容。');
  requireInput(data.models === undefined || (Array.isArray(data.models) && data.models.every((model) => typeof model === 'string')),
    '模型列表格式有误。');
  const driver = data.driver;
  requireInput(!prior || prior.driver === driver, '更换 CLI 请新建连接。');
  requireInput(!prior?.direct && !prior?.samplePort, '此连接由外部配置管理。');
  const record = { ...prior, driver, name: data.name || data.id, port: data.port,
    host: data.host || prior?.host, user: data.user || prior?.user,
    identityFile: data.identityFile || prior?.identityFile,
    proxy: { port: data.proxyPort, expectedPeer: data.expectedPeer || prior?.proxy?.expectedPeer } };
  requireInput(net.isIP(record.host), '请填写服务器的数字 IP 地址。');
  requireInput(net.isIP(record.proxy.expectedPeer), '请填写固定代理的出口 IP。');
  requireInput(typeof record.identityFile === 'string' && /^(~\/|\/)/.test(record.identityFile)
    && !/PRIVATE KEY|[\r\n]/.test(record.identityFile), '只填写 SSH 私钥的文件路径。');
  if (driver === 'claude') record.claudeAuth = data.claudeAuth || 'existing';
  if (data.workspacePort !== undefined) record.workspacePort = data.workspacePort;
  else delete record.workspacePort;
  if (data.command) record.command = data.command;
  if (data.cwd) record.cwd = data.cwd;
  if (data.knownHostsFile) record.knownHostsFile = data.knownHostsFile;
  if (driver === 'acp' && data.acpArgs) record.acpArgs = data.acpArgs.split('\n').map((s) => s.trim()).filter(Boolean);
  if (driver === 'acp') record.acpArgs ??= [];
  if (data.models?.length) {
    record.models = data.models.map((id) => prior?.models?.find((m) => m.id === id) ?? { id, name: id });
  } else delete record.models;
  return record;
}

async function connections(data, probe, signal) {
  try {
    const state = load();
    const { config, revision } = state;
    const { action, id } = data;
    if (action === 'list') return summary(state);
    requireInput(config.version === 2, '旧版配置请先迁移到 version 2。');
    requireInput(data.revision === revision, '设置已变更，请刷新后重试。');
    requireInput(typeof id === 'string' && profileId.test(id), '连接 ID 请用小写字母开头，可包含数字和短横线。');
    const prior = Object.hasOwn(config.profiles, id) ? config.profiles[id] : undefined;
    if (action === 'remove') {
      requireInput(prior && !prior.direct && !prior.samplePort, '无法移除此连接。');
      delete config.profiles[id];
    } else {
      requireInput(['save', 'test', 'connect'].includes(action), '不支持此操作。');
      requireInput(data.editing ? !!prior : !prior, '连接 ID 已存在或已改变，请刷新后重试。');
      requireInput(prior || Object.keys(config.profiles).length < 32, '最多可以保存 32 个连接。');
      config.profiles[id] = draft(data, prior);
      let profile;
      try { profile = getProfile(id, config); }
      catch { throw new InputError('请检查 SSH 用户、端口、命令路径及模型 ID，模型不可重复。'); }
      if (action === 'test' || action === 'connect') {
        try {
          const info = await probe(profile);
          if (action === 'test') return { ok: true, count: info.models?.length ?? 0 };
        } catch (error) {
          if (error.authRequired) throw new InputError('远端 CLI 需要登录。');
          if (/SOCKS5/.test(error.message)) throw new InputError('代理出口验证失败，未启动 SSH。请检查端口与出口 IP。');
          throw new InputError('测试失败。请核对 SSH 密钥、已信任的主机指纹、代理及远端 CLI。');
        }
        requireInput(!signal?.aborted, '本次添加已取消。');
        commit(config, revision);
        return { ok: true, fingerprint: profile.fingerprint };
      }
    }
    commit(config, revision);
    return summary(load());
  } catch (error) {
    return { ok: false, message: error instanceof InputError ? error.message : '无法读取或保存本机配置，请检查文件格式及权限。' };
  }
}
module.exports = { connections };
