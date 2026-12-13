const readline = require('node:readline');
const { EventEmitter } = require('node:events');
const net = require('node:net');
const os = require('node:os');

class LoginRequired extends Error {
  constructor() {
    super('Sign in to the CLI on the SSH host, then retry.');
    this.authRequired = true;
  }
}

class Wire extends EventEmitter {
  constructor(child, jsonrpc = true) {
    super();
    this.child = child;
    this.jsonrpc = jsonrpc;
    this.nextId = 0;
    this.pending = new Map();
    this.reader = readline.createInterface({ input: child.stdout });
    this.reader.on('line', (line) => {
      if (line.length > 8_000_000) {
        this.fail('Remote CLI message exceeded the transport limit.');
        this.child.kill();
        return;
      }
      let packet;
      try { packet = JSON.parse(line); } catch { return; }
      if (packet === null || typeof packet !== 'object') return;
      if (packet.method) return this.emit('packet', packet);
      const wait = this.pending.get(packet.id);
      if (wait && this.jsonrpc && packet.error?.code === -32000) wait.finish(new LoginRequired());
      else if (wait) wait.finish(packet.error ? new Error('The remote CLI rejected ' + wait.method + '.') : null, packet.result);
      else this.emit('packet', packet);
    });
    child.on('error', () => this.fail('Could not launch OpenSSH.'));
    child.on('close', (status) => {
      const messages = { 91: 'VPS did not see the expected SOCKS5 peer.', 92: 'Remote working directory is unavailable.',
        127: 'Remote CLI is not installed or is not on PATH.', 255: 'SSH authentication, host verification, or forwarding failed.' };
      this.fail(messages[status] ?? 'The remote CLI connection ended.');
    });
  }

  fail(message) {
    if (this.closed) return;
    this.closed = true;
    for (const item of this.pending.values()) item.finish(new Error(message));
    this.emit('closed', new Error(message));
  }

  send(packet) {
    if (this.closed || !this.child.stdin.writable) throw new Error('The remote CLI connection ended.');
    const outgoing = this.jsonrpc ? { jsonrpc: '2.0', ...packet } : packet;
    this.child.stdin.write(JSON.stringify(outgoing) + '\n');
  }

  request(method, params, ms = 25000) {
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const finish = (error, result) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result ?? {});
      };
      const timer = ms == null ? null : setTimeout(() => finish(new Error(method + ' timed out.')), ms);
      this.pending.set(id, { finish, method });
      try { this.send({ id, method, params }); } catch (error) { finish(error); }
    });
  }

  close() {
    this.reader.close();
    this.child.kill();
    this.fail('The remote CLI connection was closed.');
  }
}

function redact(text) {
  const host = os.hostname().split('.')[0];
  if (host.length > 3) text = text.replaceAll(host, '[local host omitted]');
  return text
    .replace(/^.*(?:\bnameserver\s+|\b(?:DNS(?:[ _-]?(?:servers?|search|suffix|resolver))?|resolv\.conf|search domains?|hostname|computername|tz|time[ _-]?zone(?:name|offset)?|locale|lang|lc_\w+|applelocale|countrycode|password|api[_-]?key|access[_-]?token|proxycommand|secret)["']?\s*[:=：]).*$/gim, '[network configuration omitted]')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[credential omitted]')
    .replace(/(?:Asia|Europe|America|Australia|Africa|Pacific|Atlantic|Indian|Antarctica)\/[a-z_+-]+(?:\/[a-z_+-]+)?|(?:UTC|GMT)\s*[+-]\d\d?(?::?\d\d)?|\+08:?00\b|China Standard Time|北京时间|北京時間|中國標準時間|中国标准时间|\b(?:CST|PRC)\b|(?:zh|en|yue)(?:[-_](?:Hans|Hant))?[-_]CN(?:\.UTF-?8)?/gi, '[region omitted]')
    .replace(/(?<![a-f\d:])[a-f\d:]*:[a-f\d:]+(?:\.\d+){0,3}(?:%[\w.-]+)?(?![a-f\d:])/gi,
      (match) => net.isIP(match.split('%')[0]) === 6 || net.isIP(match.substring(match.indexOf(':')+1).split('%')[0]) === 6 ? '[IP omitted]' : match)
    .replace(/\b(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}\b/gi, '[hardware address omitted]')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, '[IP omitted]')
    .replace(/(?<![\w:])[0-9a-f:]*:[0-9a-f:]+(?:%[\w.-]+)?(?![\w:])/gi,
      (match) => net.isIP(match.split('%')[0]) === 6 ? '[IP omitted]' : match)
    .replace(/(?:\/Users\/|\/home\/|\/Volumes\/|\/private\/var\/folders\/|~\/)[^\r\n\t <>\x60"']+/g,
      '[local path omitted]')
    .replace(/\b[A-Za-z0-9_.-]+\.(?:local|lan|home\.arpa|cn)\b/gi, '[local host omitted]');
}

function userText(blocks) {
  if (!Array.isArray(blocks)) throw new Error('A text prompt is required.');
  if (blocks.some((block) => block?.type !== 'text')) throw new Error('This connector accepts text only.');
  const candidates = blocks.filter((block) => typeof block.text === 'string' && block.text.trim()
    && !block.text.trimStart().startsWith('<cindy-library-native-read>'));
  const text = candidates.at(-1)?.text;
  if (!text) throw new Error('Send a text prompt.');
  return redact(text);
}

const effortLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const effortConfig = 'reasoning_effort';

function effortMetadata(values, preferred) {
  const efforts = Array.isArray(values) ? effortLevels.filter((value) => values.includes(value)) : [];
  return efforts.length ? { efforts, ...(efforts.includes(preferred) ? { defaultEffort: preferred } : {}) } : {};
}

function picker(models, selected, effort) {
  if (!models.length) return [];
  const current = models.some((item) => item.id === selected) ? selected : models[0].id;
  const options = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current,
    options: models.map((model) => ({ value: model.id, name: model.name })) }];
  const model = models.find((item) => item.id === current);
  if (model.efforts?.length) {
    const currentValue = model.efforts.includes(effort) ? effort : model.defaultEffort ?? 'auto';
    options.push({ id: effortConfig, name: 'Reasoning effort', category: 'thought_level', type: 'select',
      currentValue,
      options: [...(currentValue === 'auto' ? [{ value: 'auto', name: 'CLI default' }] : []),
        ...model.efforts.map((value) => ({ value, name: value === 'xhigh' ? 'Extra high' : value[0].toUpperCase() + value.slice(1) }))] });
  }
  return options;
}

function safeUsage(usage, entries) {
  return Object.fromEntries(entries.map(([to, from]) => [to, usage?.[from]])
    .filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
}

module.exports = { Wire, LoginRequired, redact, userText, picker, safeUsage, effortConfig, effortMetadata };
