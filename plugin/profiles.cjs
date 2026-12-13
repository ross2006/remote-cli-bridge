const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const { effortMetadata } = require('./wire.cjs');
const execute = promisify(execFile);

const base = path.join(os.homedir(), '.config', 'cindy-remote-cli');
const filename = path.join(base, 'profiles.json');
const presets = {
  codex: ['codex', 'app-server', '--listen', 'stdio://'],
  claude: ['claude'],
  antigravity: ['agy', 'acp'],
  grok: ['grok', '--no-auto-update', 'agent', 'stdio'],
  kimi: ['kimi', 'acp'],
  qwen: ['qwen', '--acp'],
  deepseek: ['dsh', '--profile', 'acp'],
  opencode: ['opencode', 'acp'],
  minimax: ['mcode', 'acp'],
  codebuddy: ['codebuddy', '--acp'],
  acp: [],
};
// Retain the original Claude harness key so existing Cindy account directories still resolve.
const harnessId = 'claude';
const groupOf = (driver) => ['codex', 'claude', 'opencode'].includes(driver) ? driver : 'acp';
const profileId = /^[a-z][a-z0-9-]{0,47}$/;
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/\[\]-]{0,127}$/;
const port = (n) => Number.isInteger(n) && n > 0 && n < 65536;
const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\0\r\n]/.test(value);
const remotePath = (value) => text(value) && value.startsWith('/');
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const publicModels = (items) => [...new Map((Array.isArray(items) ? items : [])
  .filter((item) => typeof item?.id === 'string' && safeId.test(item.id) && text(item.name))
  .map((item) => [item.id, { id: item.id, name: item.name.slice(0, 200), ...effortMetadata(item.efforts, item.defaultEffort) }])).values()].slice(0, 200);

function visibleModels(profile, advertised) {
  if (!profile.models.length) return advertised;
  if (!advertised.length) return profile.models;
  const byId = new Map(advertised.map((model) => [model.id, model]));
  const selected = profile.models.filter((model) => byId.has(model.id))
    .map((model) => ({ ...byId.get(model.id), name: model.name }));
  if (!selected.length) throw new Error('The configured model allowlist has no match on this host.');
  return selected;
}

function userPath(value) {
  if (!text(value)) return undefined;
  const resolved = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  return path.isAbsolute(resolved) && !/[%"\\]/.test(resolved) ? resolved : undefined;
}

function readConfig() {
  let config;
  try {
    const stat = fs.statSync(filename);
    if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid profile file.');
    config = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch (error) {
    const missing = error.code === 'ENOENT';
    const problem = new Error(missing ? 'Create ~/.config/cindy-remote-cli/profiles.json.' : 'Cannot read the profile file.');
    problem.noConfig = missing;
    throw problem;
  }
  if (![1, 2].includes(config?.version) || !config.profiles || typeof config.profiles !== 'object' || Array.isArray(config.profiles)) {
    throw new Error('Invalid profile file.');
  }
  return config;
}

function getProfile(id, config = readConfig()) {
  if (!profileId.test(id ?? '') || !Object.hasOwn(config.profiles, id)) throw new Error('Unknown CLI profile.');
  const input = config.profiles[id];
  if (!input) throw new Error('This CLI profile is not configured.');
  const driver = config.version === 1 ? id : input.driver;
  if (!Object.hasOwn(presets, driver)) throw new Error('Unknown CLI driver.');
  const name = input.name ?? id;
  const { host, user, cwd = '/tmp', proxy, direct = false, models, samplePort } = input;
  const identityFile = userPath(input.identityFile);
  const knownHostsFile = userPath(input.knownHostsFile ?? '~/.ssh/known_hosts');
  const sshPort = input.port ?? 22;
  const command = input.command ?? presets[driver][0];
  const nativeArgs = input.acpArgs ?? presets[driver].slice(1);
  if (!text(name) || name.length > 64 || !net.isIP(host) || typeof user !== 'string' || !/^[a-z_][a-z0-9_.-]{0,63}$/i.test(user)
    || !remotePath(cwd) || !identityFile || !knownHostsFile || !port(sshPort)
    || typeof command !== 'string' || !(/^[\w.][\w.-]*$/.test(command) || remotePath(command))
    || (input.acpArgs !== undefined && ['codex', 'claude'].includes(driver))
    || (driver === 'acp' && input.acpArgs === undefined)
    || !Array.isArray(nativeArgs) || nativeArgs.length > 16 || !nativeArgs.every(text)
    || (samplePort !== undefined && (!port(samplePort) || samplePort < 1024))
    || (input.workspacePort !== undefined && (!port(input.workspacePort) || input.workspacePort < 1024 || samplePort !== undefined))
    || (input.claudeAuth !== undefined && (driver !== 'claude' || !['bare', 'existing'].includes(input.claudeAuth)))
    || (proxy && direct) || typeof direct !== 'boolean') {
    throw new Error('Invalid SSH or CLI profile fields.');
  }
  if (!direct && (!proxy || !port(proxy.port) || !net.isIP(proxy.expectedPeer))) {
    throw new Error('Configure a verified loopback SOCKS5 proxy or explicitly opt in to direct SSH.');
  }
  const defaultModels = driver === 'claude' ? ['sonnet', 'opus', 'haiku'].map((name) => ({
    id: name, name: name[0].toUpperCase() + name.slice(1),
  })) : [];
  const profile = {
    id, driver, name, host, user, cwd, identityFile, knownHostsFile, sshPort, command, nativeArgs, samplePort,
    stockAcp: input.acpArgs === undefined,
    workspacePort: input.workspacePort, claudeAuth: input.claudeAuth ?? 'bare',
    proxy: direct ? null : { port: proxy.port, expectedPeer: canonicalIp(proxy.expectedPeer) },
    models: publicModels(models ?? defaultModels).map(({ id, name }) => ({ id, name })),
  };
  if (models !== undefined && (!Array.isArray(models) || models.length === 0 || models.length !== profile.models.length)) {
    throw new Error('A model allowlist must contain unique valid IDs and labels.');
  }
  profile.group = groupOf(driver);
  profile.routeKey = crypto.createHash('sha256').update(JSON.stringify([
    driver, canonicalIp(host), user, sshPort, cwd, command, nativeArgs, identityFile, knownHostsFile,
  ])).digest('hex');
  profile.fingerprint = crypto.createHash('sha256').update(JSON.stringify(profile)).digest('hex');
  return profile;
}

function listProfiles(config = readConfig()) {
  if (Object.keys(config.profiles).length > 32) throw new Error('Keep at most 32 profiles across all CLI types.');
  return Object.keys(config.profiles).flatMap((id) => {
    try { return [getProfile(id, config)]; } catch { return []; }
  });
}

function canonicalIp(value) {
  if (net.isIP(value) === 6) return new URL('http://[' + value + ']').hostname.slice(1, -1);
  return value;
}

async function ssh(profile, args, sample) {
  const flags = ['-T', '-F', '/dev/null', '-p', String(profile.sshPort), '-l', profile.user,
    '-i', profile.identityFile, '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'GlobalKnownHostsFile=/dev/null',
    '-o', 'UserKnownHostsFile="' + profile.knownHostsFile + '"', '-o', 'UpdateHostKeys=no',
    '-o', 'CheckHostIP=no', '-o', 'CanonicalizeHostname=no', '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no', '-o', 'ConnectTimeout=10', '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=2', '-o', 'ExitOnForwardFailure=yes', '-o', 'LogLevel=ERROR'];
  let guard = '';
  if (profile.proxy) {
    const endpoint = '127.0.0.1:' + profile.proxy.port;
    let response;
    try {
      response = await execute('/usr/bin/curl', ['-q', '--noproxy', '', '--socks5', endpoint,
        '--max-time', '8', '--fail', '--silent', 'https://1.1.1.1/cdn-cgi/trace'],
      { maxBuffer: 16384 });
    } catch {
      throw new Error('SOCKS5 exit verification failed. SSH was not started.');
    }
    const peer = /^ip=([^\r\n]+)$/m.exec(response.stdout)?.[1];
    if (!net.isIP(peer ?? '') || canonicalIp(peer) !== profile.proxy.expectedPeer) {
      throw new Error('SOCKS5 exit did not match the configured IP. SSH was not started.');
    }
    flags.push('-o', 'ProxyCommand=/usr/bin/nc -X 5 -x ' + endpoint + ' %h %p');
    guard = 'expected=' + quote(profile.proxy.expectedPeer) + '; '
      + 'if [ -n "$SSH_CONNECTION$SSH_CLIENT" ]; then '
      + 'for peer in "$SSH_CONNECTION" "$SSH_CLIENT"; do [ -z "$peer" ] || [ "${peer%% *}" = "$expected" ] || exit 91; done; '
      + 'else tr "\\000" "\\n" < /proc/$$/environ | awk -v expected="$expected" -F"[= ]" '
      + quote('$1=="SSH_CONNECTION" || $1=="SSH_CLIENT" {seen++; if ($2==expected) ok++} END {exit !(seen && seen==ok)}')
      + ' || exit 91; fi; unset expected peer; ';
  }
  if (sample) flags.push('-R', '127.0.0.1:' + (sample.remotePort ?? profile.samplePort) + ':127.0.0.1:' + sample.localPort);
  let setup = 'cd ' + quote(profile.cwd) + ' || exit 92; ';
  if (sample?.controller) {
    const id = args[args.findIndex((item) => item === '--resume' || item === '--session-id') + 1];
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Invalid remote workspace session.');
    setup = 'work=/tmp/remote-cli-' + id + '; mkdir -m 700 "$work" || exit 92; '
      + 'trap \'rmdir "$work" 2>/dev/null || :\' EXIT; cd "$work" || exit 92; ';
  }
  const command = guard + setup
    + 'unset SSH_CONNECTION SSH_CLIENT SSH_TTY; export TZ=UTC PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; '
    + 'export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-${no_proxy:-}}"; export no_proxy="$NO_PROXY"; '
    + (sample?.controller ? '' : 'exec ') + [profile.command, ...args].map(quote).join(' ');
  const child = spawn('/usr/bin/ssh', [...flags, '--', profile.host, command], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => {});
  return child;
}

module.exports = { base, getProfile, listProfiles, readConfig, harnessId, presets, profileId, publicModels, visibleModels, safeId, ssh };
