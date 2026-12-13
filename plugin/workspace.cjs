const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { activity } = require('./activity.cjs');
const { redact } = require('./wire.cjs');
const { toolServer } = require('./sample.cjs');
const { controller, kinds } = require('./controller.cjs');

const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const sandbox = [
  '(version 1)', '(deny default)', '(allow process-exec process-fork)', '(allow signal (target self))',
  '(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name-prefix "kern.os") (sysctl-name "kern.argmax")',
  '  (sysctl-name-prefix "machdep.cpu.") (sysctl-name "kern.usrstack64") (sysctl-name "kern.version"))',
  '(allow file-read-metadata (path-ancestors (param "WORK")) (path-ancestors (param "TMP"))',
  '  (literal "/Library/Developer") (literal "/Library/Developer/CommandLineTools")',
  '  (literal "/tmp") (literal "/var") (literal "/etc") (literal "/opt") (literal "/usr") (literal "/System") (literal "/Library"))',
  '(allow file-read* file-map-executable (literal "/") (literal "/private/var/select/sh")',
  '  (subpath "/usr/bin") (subpath "/bin") (subpath "/usr/lib") (subpath "/usr/share")',
  '  (subpath "/usr/sbin") (subpath "/sbin") (subpath "/usr/libexec") (subpath "/usr/include")',
  '  (subpath "/Library/Java/JavaVirtualMachines") (subpath "/Library/Developer/CommandLineTools/Library/Frameworks")',
  '  (subpath "/System/Library") (subpath "/Library/Frameworks") (subpath "/Library/Fonts")',
  '  (subpath "/Library/Developer/CommandLineTools/usr") (subpath "/Library/Developer/CommandLineTools/SDKs")',
  '  (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
  '; TOOL_DIRECTORIES',
  '(allow file-write-data (literal "/dev/null"))',
  '(allow file-read* file-write* file-map-executable (subpath (param "WORK")) (subpath (param "TMP")))',
  '(deny file-write-unlink (literal (param "WORK")) (literal (param "TMP")))',
  '(deny network*)',
  '(deny file-read* file-write* process-exec file-map-executable',
  '  (regex #"/[.]([sS][sS][hH]|aws|docker|config|gnupg|claude|codex|env|netrc|kube|npmrc|pypirc|git-credentials)([./]|$)")',
  '  (regex #"/[^/]*(password|secret|private[-_ ]key|api[-_ ]key|credentials|access[-_ ]token)[^/]*$")',
  '  (regex #"/(ssh|ssh-agent|ssh-add|ssh-keygen|ssh-keyscan|sftp|scp|security|known_hosts|authorized_keys|ssh_config|credentials|id_rsa|id_ecdsa|id_ed25519|resolv[.]conf)$")',
  '  (regex #"[.](key|pem|pfx|p12|ppk|KEY|PEM|PFX|P12|PPK)$"))',
].join('\n');

// Discover executable directories, never import the user's shell startup files or full environment.
async function toolchain(home) {
  const dirs = new Set();
  const bins = new Set();
  async function add(dir, bin = false) {
    if (dir.includes(':') || /[\r\n]/.test(dir)) return;
    if (await fs.realpath(dir).catch(() => null) !== dir) return;
    if (!(await fs.stat(dir)).isDirectory()) return;
    dirs.add(dir);
    if (bin) bins.add(dir);
  }
  for (const prefix of ['/opt/homebrew', '/usr/local', '/opt/local']) {
    for (const name of ['bin', 'sbin', 'Cellar', 'opt', 'lib', 'libexec', 'include', 'share']) {
      await add(path.join(prefix, name), name === 'bin' || name === 'sbin');
    }
  }
  for (const suffix of ['.nvm/versions/node', '.rustup/toolchains', '.pyenv/versions', '.local/share/uv/python', '.local/opt']) {
    const dir = path.join(home, suffix);
    if (await fs.realpath(dir).catch(() => null) !== dir) continue;
    const versions = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()
      && /^[a-z0-9_-][a-z0-9._+-]*$/i.test(e.name)).map((e) => e.name);
    const order = new Intl.Collator('en', { numeric: true });
    for (const version of versions.sort(order.compare).reverse()) {
      const root = path.join(dir, version);
      if (!(await fs.stat(path.join(root, 'bin')).catch(() => null))?.isDirectory()) continue;
      await add(root);
      bins.add(path.join(root, 'bin'));
    }
  }
  for (const item of ['.local/bin', '.cargo/bin', '.bun/bin', 'go/bin']) await add(path.join(home, item), true);
  const params = [], rules = [];
  for (const dir of dirs) {
    const key = 'TOOLS' + rules.length;
    params.push('-D', key + '=' + dir);
    rules.push('(allow file-read-metadata (path-ancestors (param "' + key + '")))\n'
      + '(allow file-read* file-map-executable (subpath (param "' + key + '")))');
  }
  const search = [...bins, '/Library/Developer/CommandLineTools/usr/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin',
    './.tools/bin', './node_modules/.bin', './.venv/bin'].join(':');
  return { params, profile: sandbox.replace('; TOOL_DIRECTORIES', rules.join('\n')), search };
}

// Some R builds expand %U during startup by querying the computer name. Keep that
// operation blocked and supply explicit library paths in a disposable runtime view.
async function rRuntime(temp) {
  const source = await fs.realpath('/opt/homebrew/opt/r/lib/R').catch(() => null);
  const version = source?.match(/^\/opt\/homebrew\/Cellar\/r\/(\d+\.\d+)[^/]*\/lib\/R$/)?.[1];
  if (!version) return {};
  const dest = path.join(temp, 'runtime');
  const profile = 'library/base/R/Rprofile';
  const script = 'bin/R';
  const excluded = new Set(['bin', script, 'library', 'library/base', 'library/base/R', profile]);
  for (const sub of ['', 'bin', 'library', 'library/base', 'library/base/R']) {
    await fs.mkdir(path.join(dest, sub));
    const entries = await fs.readdir(path.join(source, sub));
    await Promise.all(entries.map(async (entry) => {
      const relative = path.join(sub, entry);
      if (!excluded.has(relative)) await fs.symlink(path.join(source, relative), path.join(dest, relative));
    }));
  }
  const init = await fs.readFile(path.join(source, profile), 'utf8');
  await fs.writeFile(path.join(dest, profile), init.replace(/\.expand_R_libs_env_var\(Sys\.getenv\("(R_LIBS_(?:SITE|USER))"\)\)/g,
    'Sys.getenv("$1")'));
  const launcher = await fs.readFile(path.join(source, script), 'utf8');
  await fs.writeFile(path.join(dest, script), launcher.replace(/^R_HOME_DIR=.*$/m, 'R_HOME_DIR="' + dest + '"'), { mode: 0o700 });
  return { RHOME: dest, R_LIBS_SITE: '/opt/homebrew/lib/R/' + version + '/site-library' };
}

async function macWorkspace(cwd) {
  if (process.platform !== 'darwin' || !path.isAbsolute(cwd ?? '')) throw new Error('Select a Mac project folder.');
  const root = await fs.realpath(cwd);
  const home = os.homedir();
  const blocked = [home, ...['Desktop', 'Documents', 'Downloads'].map((item) => path.join(home, item))];
  if (blocked.includes(root) || !root.startsWith(home + '/') || root.startsWith(home + '/Library/')
    || root === home + '/Library' || root.split('/').some((part) => part.startsWith('.'))) {
    throw new Error('Select a specific project folder under your home directory.');
  }
  const initial = await fs.stat(root);
  if (!initial.isDirectory()) throw new Error('Select a project folder.');
  await fs.access('/usr/bin/sandbox-exec');
  const runtimeTools = await toolchain(home);
  const tools = [{ name: 'Bash', description: 'Run any installed command, pipeline, compiler or project script in the selected Mac project sandbox. Check availability with command -v. Use relative paths and save large outputs to files. Poll Wait with job_id when running.',
    inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } },
  { name: 'Wait', description: 'Wait for the existing Mac command. Repeat while running. Never restart the command.',
    inputSchema: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] } }];
  async function run(command, signal, display) {
    const stat = await fs.lstat(root);
    if (stat.ino !== initial.ino || stat.dev !== initial.dev || (await fs.realpath(root)) !== root) {
      throw new Error('The selected folder changed.');
    }
    const temp = await fs.mkdtemp('/private/tmp/cli-work-');
    try {
      const runtime = await rRuntime(temp).catch(() => ({}));
      await fs.writeFile(path.join(temp, 'run.sh'), command, { mode: 0o600 });
      const guard = '[[ "$(/usr/bin/stat -f %d:%i .)" == "$1" ]] || exit 125\nexec /bin/bash --noprofile --norc "$TMPDIR/run.sh"';
      const child = spawn('/usr/bin/sandbox-exec', ['-D', 'WORK=' + root, '-D', 'TMP=' + temp,
        ...runtimeTools.params, '-p', runtimeTools.profile,
        '/bin/bash', '--noprofile', '--norc', '-c', guard, 'task', stat.dev + ':' + stat.ino], {
        cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { HOME: temp, TMPDIR: temp, TZ: 'UTC', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8',
          PATH: (runtime.RHOME ? runtime.RHOME + '/bin:' : '') + runtimeTools.search,
          SDKROOT: '/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk',
          GIT_TERMINAL_PROMPT: '0', npm_config_offline: 'true',
          R_LIBS_USER: path.join(temp, 'R'), ...runtime, R_ENVIRON_USER: '/dev/null',
          R_PROFILE_USER: '/dev/null',
          MPLBACKEND: 'Agg', PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', GIT_CONFIG_NOSYSTEM: '1' },
      });
      const kill = () => { if (child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } };
      signal.addEventListener('abort', kill, { once: true });
      if (signal.aborted) kill();
      let output = '';
      display.running(() => output.slice(0, Math.max(0, output.lastIndexOf('\n', 64000)))
        .replaceAll(root, '.').replaceAll(temp, '[tmp]'));
      for (const pipe of [child.stdout, child.stderr]) {
        pipe.setEncoding('utf8');
        pipe.on('data', (chunk) => { if (output.length <= 64000) output += chunk; });
      }
      child.once('exit', kill);
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      }).finally(() => signal.removeEventListener('abort', kill));
      const truncated = output.length > 64000;
      if (truncated) output = output.slice(0, Math.max(0, output.lastIndexOf('\n', 64000)));
      return textResult(JSON.stringify({ exit_code: code, output: redact(output.replaceAll(root, '.').replaceAll(temp, '[tmp]')), truncated }), code !== 0);
    } finally { await fs.rm(temp, { recursive: true, force: true }); }
  }
  let job;
  return { name: 'workspace', tools, binding: [root, initial.dev, initial.ino],
    reset() { job = undefined; },
    async call(name, args, signal, display) {
      if (name === 'Bash') {
        if (job) return textResult('Wait for the current command using job_id ' + job.id, true);
        if (typeof args.command !== 'string' || !args.command.trim()) throw new Error('Missing command.');
        const result = run(args.command, signal, display).catch(() => textResult('Isolated command failed.', true));
        job = { id: crypto.randomUUID(), result };
        // Complete the original card even if the CLI has not called Wait yet.
        result.then(display.finish);
      } else if (!job || args.job_id !== job.id) throw new Error('Unknown job.');
      const current = job;
      let timer;
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 30000); });
      const result = await Promise.race([current.result, timeout]).finally(() => clearTimeout(timer));
      if (!result) return textResult(JSON.stringify({ status: 'running', job_id: current.id }));
      if (current === job) job = null;
      return result;
    } };
}

async function workspaceServer(profile, params, remote, requestPermission, notify) {
  const target = remote ? await controller(params.mcpServers) : await macWorkspace(params.cwd);
  const port = profile.workspacePort ?? crypto.randomInt(20000, 60000);
  let turn;
  const server = await toolServer(port, target.tools, async (name, args, send) => {
    const current = turn;
    if (!current || current.signal.aborted) return send({ result: textResult('No active turn.', true) });
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return send({ result: textResult('Invalid tool arguments.', true) });
    }
    const card = { toolCallId: crypto.randomUUID(), title: name, name: 'mcp:' + target.name + ':' + name,
      kind: kinds[name] ?? 'read', status: 'pending', rawInput: args };
    // A Wait request only polls the existing job. It never starts another command.
    const polling = !remote && name === 'Wait';
    const display = polling ? null : activity(notify, card, current.signal, target.clean);
    let result;
    try {
      const allowed = polling || await requestPermission(card, current.signal);
      if (allowed && !current.signal.aborted) {
        if (remote) display.running();
        result = await target.call(name, args, current.signal, display);
        if (!remote && !result.isError) return send({ result });
      } else result = textResult('Permission denied. Do not repeat the operation.', true);
    } catch { result = textResult('Task tool failed. Check existing outputs before retrying.', true); }
    display?.finish(result);
    send({ result });
  });
  const stop = () => { turn?.abort(); turn = undefined; target.reset?.(); };
  return { ...server, name: target.name, tools: target.tools, controller: remote,
    binding: target.binding && crypto.createHash('sha256').update(JSON.stringify(target.binding)).digest('hex'),
    begin() { turn = new AbortController(); }, stop,
    close() { stop(); server.close(); } };
}

module.exports = { workspaceServer };
