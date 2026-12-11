const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const execute = promisify(execFile);

const base = path.join(os.homedir(), '.config', 'cindy-remote-cli');
const filename = path.join(base, 'profiles.json');
const presets = {
  codex: ['codex', 'app-server', '--listen', 'stdio://'],
  claude: ['claude'],
  antigravity: ['agy', 'acp'],
  grok: ['grok', '--no-auto-update', 'agent', 'stdio'],
};
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_.:/\[\]-]{0,127}$/;
const port = (n) => Number.isInteger(n) && n > 0 && n < 65536;
const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 300 && !/[\0\r\n]/.test(value);
const remotePath = (value) => text(value) && value.startsWith('/');
const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const publicModels = (items) => [...new Map((Array.isArray(items) ? items : [])
  .filter((item) => typeof item?.id === 'string' && safeId.test(item.id) && text(item.name))
  .map((item) => [item.id, { id: item.id, name: item.name.slice(0, 200) }])).values()].slice(0, 100);

function userPath(value) {
  if (!text(value)) return undefined;
  const resolved = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  return path.isAbsolute(resolved) && !/[%"\\]/.test(resolved) ? resolved : undefined;
}

function getProfile(id) {
  if (!Object.hasOwn(presets, id)) throw new Error('Unknown CLI profile.');
  let config;
  try {
    const stat = fs.statSync(filename);
    if (!stat.isFile() || stat.size > 65536) throw new Error('Invalid profile file.');
    config = JSON.parse(fs.readFileSync(filename, 'utf8'));
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? 'Create ~/.config/cindy-remote-cli/profiles.json.' : 'Cannot read the profile file.');
  }

  const input = config.profiles?.[id];
  if (!input) throw new Error('This CLI profile is not configured.');
  const { host, user, cwd = '/tmp', proxy, direct = false, models, samplePort } = input;
  const identityFile = userPath(input.identityFile);
  const knownHostsFile = userPath(input.knownHostsFile ?? '~/.ssh/known_hosts');
  const sshPort = input.port ?? 22;
  const command = input.command ?? presets[id][0];
  const nativeArgs = input.acpArgs ?? presets[id].slice(1);
  if (config.version !== 1 || !net.isIP(host) || !/^[a-z_][a-z0-9_.-]{0,63}$/i.test(user)
    || !remotePath(cwd) || !identityFile || !knownHostsFile || !port(sshPort)
    || typeof command !== 'string' || !(/^[\w.][\w.-]*$/.test(command) || remotePath(command))
    || (input.acpArgs !== undefined && !['antigravity', 'grok'].includes(id))
    || !Array.isArray(nativeArgs) || nativeArgs.length > 16 || !nativeArgs.every(text)
    || (samplePort !== undefined && (!port(samplePort) || samplePort < 1024))
    || (proxy && direct) || typeof direct !== 'boolean') {
    throw new Error('Invalid SSH or CLI profile fields.');
  }
  if (!direct && (!proxy || !port(proxy.port) || !net.isIP(proxy.expectedPeer))) {
    throw new Error('Configure a verified loopback SOCKS5 proxy or explicitly opt in to direct SSH.');
  }
  const defaultModels = id === 'claude' ? ['sonnet', 'opus', 'haiku'].map((name) => ({
    id: name, name: name[0].toUpperCase() + name.slice(1),
  })) : [];
  const profile = {
    id, host, user, cwd, identityFile, knownHostsFile, sshPort, command, nativeArgs, samplePort,
    stockAcp: input.acpArgs === undefined,
    proxy: direct ? null : { port: proxy.port, expectedPeer: canonicalIp(proxy.expectedPeer) },
    models: publicModels(models ?? defaultModels),
  };
  profile.fingerprint = crypto.createHash('sha256').update(JSON.stringify(profile)).digest('hex');
  return profile;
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
    guard = 'set -- ${SSH_CONNECTION:-}; [ "${1:-}" = ' + quote(profile.proxy.expectedPeer) + ' ] || exit 91; ';
  }
  if (sample) flags.push('-R', '127.0.0.1:' + profile.samplePort + ':127.0.0.1:' + sample.localPort);
  const command = guard + 'cd ' + quote(profile.cwd) + ' || exit 92; '
    + 'unset SSH_CONNECTION SSH_CLIENT SSH_TTY; export PATH="$HOME/.local/bin:$HOME/.cargo/bin:$PATH"; '
    + (sample ? 'export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"; export no_proxy="$NO_PROXY"; ' : '')
    + 'exec ' + [profile.command, ...args].map(quote).join(' ');
  const child = spawn('/usr/bin/ssh', [...flags, '--', profile.host, command], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  child.stdin.on('error', () => {});
  return child;
}

module.exports = { base, getProfile, presets, publicModels, safeId, ssh };
