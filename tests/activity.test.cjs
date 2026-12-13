const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'activity-')));
process.env.HOME = home;
const { activity, clean } = require('../plugin/activity.cjs');
const { workspaceServer } = require('../plugin/workspace.cjs');
const { sampleServer } = require('../plugin/sample.cjs');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const text = update => update.content[0].content.text;
async function call(service, name, args) {
  const url = new URL(service.url);
  url.port = service.localPort;
  return (await (await fetch(url, { method: 'POST', body: JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }) })).json()).result;
}

test('redacted, bounded display and controller cancellation', () => {
  const events = [], ctl = new AbortController();
  const card = { toolCallId: 'tool1234', name: 'mcp:cindy_exec:Read',
    rawInput: { file_path: 'study.txt', command: 'echo 192.0.2.5\nAuthorization: Bearer dummy\nTZ=Europe/Paris\nDNS: sample.invalid' } };
  const view = activity((_, data) => events.push(data), card, ctl.signal);
  view.running(() => 'sample\nTOKEN=privateExample\n');
  ctl.abort();
  view.finish({ content: [] });
  assert.equal(events.length, 3);
  assert.equal(events.at(-1).status, 'failed');
  assert.match(text(events.at(-1)), /stopped/);
  assert.match(card.rawInput.command, /dummy/);
  assert.doesNotMatch(JSON.stringify(events), /dummy|192\.0|Paris|invalid|privateExample/);
  assert.match(clean('head' + 'x'.repeat(25000) + 'tail'), /^head.*\n… .* …\n.*tail$/);
  assert.doesNotMatch(clean('-----BEGIN PRIVATE KEY-----\nexample'), /example/);
});

test('explicit sample has an actual result card', async t => {
  const events = [];
  const service = await sampleServer(30000, (_, data) => events.push(data));
  t.after(() => service.close());
  service.begin('/sample');
  await call(service, 'run_sample_analysis', {});
  assert.match(text(events.at(-1)), /summary\.json/);
});

test('actual sandbox failures, denied permission and real Wait share correct cards',
  { skip: process.platform !== 'darwin', timeout: 65000 }, async t => {
    const events = [], approvals = [];
    const cwd = path.join(home, 'study');
    fs.mkdirSync(cwd);
    const service = await workspaceServer({}, { cwd }, false, async card => {
      approvals.push(card.rawInput.command);
      return approvals.length > 1;
    }, (type, data) => events.push({ type, ...data }));
    t.after(() => service.close());
    service.begin();
    assert.ok((await call(service, 'Bash', { command: 'touch forbidden' })).isError);
    assert.ok(!fs.existsSync(path.join(cwd, 'forbidden')));
    assert.match(text(events.at(-1)), /Permission denied/);
    const cmd = 'echo stderr-test >&2; exit 7';
    assert.ok((await call(service, 'Bash', { command: cmd })).isError);
    assert.equal(events.at(-1).status, 'failed');
    assert.match(text(events.at(-1)), /Exit 7.*\nstderr-test/);
    assert.equal(events.at(-2).rawInput.command, cmd);
    events.length = 0;
    const command = 'echo once >> count; echo fitting; echo 192.0.2.4; sleep 32; echo finished';
    const start = await call(service, 'Bash', { command });
    const job = JSON.parse(start.content[0].text);
    assert.equal(job.status, 'running');
    assert.ok(events.some(e => e.rawInput?.latest_output?.includes('fitting')));
    assert.ok(events.every(e => e.status !== 'completed'));
    const result = await call(service, 'Wait', { job_id: job.job_id });
    assert.equal(JSON.parse(result.content[0].text).exit_code, 0);
    assert.equal(events.filter(e => e.type === 'tool_call').length, 1);
    assert.equal(new Set(events.map(e => e.toolCallId)).size, 1);
    assert.equal(events.at(-1).status, 'completed');
    assert.match(text(events.at(-1)), /Exit 0[\s\S]*finished/);
    assert.doesNotMatch(JSON.stringify(events), /192\.0\.2\.4/);
    assert.equal(fs.readFileSync(path.join(cwd, 'count'), 'utf8'), 'once\n');
    assert.equal(approvals.length, 3);
    assert.equal(approvals.at(-1), command);
  });
