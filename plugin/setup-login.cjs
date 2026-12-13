const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { connections } = require('./connections.cjs');
const { getProfile } = require('./profiles.cjs');

const launch = (url) => promisify(execFile)('/usr/bin/open', [url]);
const assets = new Map([['/', ['settings.html', 'text/html']], ['/settings.css', ['settings.css','text/css']],
  ['/settings.js', ['settings.js','text/javascript']], ['/icon.png', ['icon.png','image/png']]]);
const failed = { ok: false, error: 'failed', message: '无法打开本机 SSH 设置。请在插件详情页检查配置。' };
const cancelled = { ok: false, error: 'cancelled' };

// A single Cindy Add account invocation owns this loopback endpoint. The random
// fragment is stripped immediately by the page and never sent in request URLs.
function setupLogin({ signal, probe, bind, open = launch }) {
  if (signal.aborted) return Promise.resolve(cancelled);
  const token = crypto.randomBytes(32).toString('hex');
  const lifetime = new AbortController();
  return new Promise((resolve) => {
    let origin, busy = false, finished = false;
    const server = http.createServer(serve);
    const abort = () => finish(cancelled);
    const timer = setTimeout(() => finish({ ok: false, error: 'timeout' }), 10 * 60 * 1000);
    // Cindy cancels idle login RPCs. No connection data is logged.
    const pulse = setInterval(() => process.stderr.write('Waiting for SSH account setup.\n'), 15000);
    function finish(result) {
      if (finished) return;
      finished = true;
      lifetime.abort();
      clearInterval(pulse);
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      server.close();
      server.closeIdleConnections();
      resolve(result);
    }
    async function serve(req, res) {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Connection', 'close');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      const reject = (code) => res.writeHead(code).end();
      const send = (data) => res.writeHead(200, { 'Content-Type':'application/json' }).end(JSON.stringify(data));
      if (finished || !origin || 'http://' + req.headers.host !== origin) return reject(403);
      if (req.method === 'GET' && assets.has(req.url)) {
        const [name, type] = assets.get(req.url);
        try {
          const body = fs.readFileSync(path.join(__dirname, name));
          return res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(body);
        } catch { return reject(500); }
      }
      if (req.method !== 'POST' || req.url !== '/setup' || req.headers.origin !== origin
        || req.headers['x-bridge-setup'] !== token || req.headers['content-type'] !== 'application/json') return reject(403);
      if (busy) return reject(409);
      busy = true;
      try {
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 65536) return reject(413);
        }
        if (finished) return reject(410);
        const data = JSON.parse(body);
        if (!['list','test','connect','select','cancel'].includes(data?.action)) return reject(400);
        if (data.action === 'cancel') {
          send({ ok: true });
          finish(cancelled);
          return;
        }
        let fingerprint;
        if (data.action === 'select') {
          const profile = getProfile(data.id);
          if (!profile.proxy || profile.samplePort) return send({ ok: false, message: '请选择固定代理连接。' });
          await probe(profile);
          fingerprint = profile.fingerprint;
        } else {
          if (data.editing) return reject(400);
          const result = await connections(data, probe, lifetime.signal);
          if (!result.ok || data.action !== 'connect') return send(result);
          fingerprint = result.fingerprint;
        }
        if (finished) return reject(410);
        await bind(data.id, fingerprint);
        send({ ok: true, connected: true });
        finish({ ok: true });
      } catch {
        send({ ok: false, message: '无法绑定。请检查已保存的连接和远端 CLI，已绑定的账号不能改绑。' });
      } finally { busy = false; }
    }
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    server.on('error', () => finish(failed));
    signal.addEventListener('abort', abort, { once: true });
    server.listen(0, '127.0.0.1', async () => {
      if (finished) return server.close();
      origin = 'http://127.0.0.1:' + server.address().port;
      try { await open(origin + '/#' + token); } catch { finish(failed); }
    });
  });
}
module.exports = { setupLogin };
