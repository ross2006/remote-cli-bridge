(() => {
  'use strict';
  const el = (id) => document.getElementById(id);
  const value = (id) => el(id).value.trim();
  const login = location.protocol === 'http:' && location.hostname === '127.0.0.1';
  const token = login ? location.hash.slice(1) : '';
  const channel = login ? null : new BroadcastChannel('bridge-settings-v1');
  if (login) {
    history.replaceState(null, '', '/');
    document.body.classList.add('login');
    el('heading').textContent = '添加 SSH 账号';
    el('brand').hidden = el('closeLogin').hidden = false;
    el('refresh').hidden = true;
    el('submit').textContent = '连接并绑定';
    el('profileId').parentElement.hidden = true;
  }
  let state, editing = false, busy = false, suggested;
  const notify = (text = '', kind = '') => {
    el('status').textContent = text;
    el('status').dataset.kind = kind;
  };
  function request(params) {
    if (login) {
      return fetch('/setup', { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'Content-Type':'application/json', 'X-Bridge-Setup':token },
        body: JSON.stringify(params) }).then((r) => r.ok ? r.json() : null).catch(() => null);
    }
    return new Promise((resolve) => {
      const id = crypto.randomUUID();
      const finish = (reply) => {
        clearTimeout(timeout);
        clearInterval(retry);
        channel.removeEventListener('message', receive);
        resolve(reply);
      };
      const receive = ({ data }) => {
        if (data?.type === 'response' && data.id === id) finish(data.reply);
      };
      const timeout = setTimeout(() => finish(null), params.action === 'test' ? 95000 : 10000);
      // The settings frame may be ready before the resident worker. Retry reads only.
      const send = () => channel.postMessage({ type: 'request', id, params });
      const retry = params.action === 'list' ? setInterval(send, 650) : undefined;
      channel.addEventListener('message', receive);
      send();
    });
  }
  function controls() {
    const cli = value('driver');
    el('authLabel').hidden = cli !== 'claude';
    el('argsLabel').hidden = cli !== 'acp';
    el('command').required = cli === 'acp' && !editing;
    if (el('command').required) el('advanced').open = true;
    el('workspaceOptions').hidden = !el('workspace').checked;
    el('workspacePort').disabled = !el('workspace').checked;
    el('workspacePort').required = el('workspace').checked;
    if (!editing && (!value('profileId') || value('profileId') === suggested)) {
      let n = 1;
      while (state.items.some((item) => item.id === cli + '-' + n)) n++;
      suggested = cli + '-' + n;
      el('profileId').value = suggested;
    }
  }
  function edit(item) {
    editing = !!item;
    el('editor').reset();
    el('advanced').open = false;
    el('editor').hidden = false;
    el('next').hidden = el('confirm').hidden = el('add').hidden = el('profiles').hidden = true;
    el('driver').disabled = el('profileId').disabled = editing;
    el('remove').hidden = el('editHint').hidden = !editing;
    el('cancel').hidden = !state.items.length;
    for (const key of ['host','user','identityFile','expectedPeer','command','knownHostsFile','cwd','acpArgs']) {
      const field = el(key);
      field.dataset.example ??= field.placeholder;
      field.placeholder = editing ? '留空沿用原值' : field.dataset.example;
      field.required = !editing && ['host','user','identityFile','expectedPeer'].includes(key);
    }
    if (item) {
      el('profileId').value = item.id;
      for (const key of ['driver','name','port','proxyPort','workspacePort','claudeAuth']) {
        if (item[key] != null) el(key).value = item[key];
      }
      el('workspace').checked = !!item.workspacePort;
      el('models').value = item.models?.join(', ') || '';
    }
    controls();
    notify();
  }
  function showBinding(id) {
    el('saved').textContent = id;
    el('next').hidden = false;
  }
  function display(saved) {
    el('editor').reset();
    el('editor').hidden = el('next').hidden = true;
    el('profiles').hidden = false;
    el('profiles').replaceChildren();
    el('add').hidden = state.legacy || state.items.length >= 32;
    el('count').textContent = state.items.length + ' / 32';
    notify();
    for (const item of state.items) {
      const row = document.createElement('div');
      row.className = 'connection';
      const text = document.createElement('div');
      const title = document.createElement('strong');
      title.textContent = item.name;
      const subtitle = document.createElement('span');
      subtitle.className = 'note';
      const label = Array.from(el('driver').options).find((option) => option.value === item.driver)?.text || item.driver;
      subtitle.textContent = [label, item.id, item.workspacePort ? 'Mac 项目' : '聊天', item.editable ? '' : '文件管理'].filter(Boolean).join(' · ');
      text.append(title, subtitle);
      row.append(text);
      function button(name, click) {
        const node = document.createElement('button');
        node.textContent = name;
        node.onclick = () => { if (!busy) click(); };
        row.append(node);
      }
      if (login) {
        if (item.proxyPort && !item.samplePort) button('连接并绑定', () => run('select', item.id));
      } else {
        if (item.editable) button('编辑', () => edit(item));
        button('绑定账号', () => showBinding(item.id));
      }
      el('profiles').append(row);
    }
    if (state.legacy) notify('当前使用旧版配置。请先迁移至 version 2，再使用表单编辑。');
    else if (!state.items.length) edit();
    if (saved) showBinding(saved);
  }
  async function run(action, selected) {
    if (busy) return;
    let params = { action };
    if (action === 'select') params.id = selected;
    else if (!['list','cancel'].includes(action)) {
      if (action !== 'remove' && !el('editor').reportValidity()) return;
      params = { action, id: value('profileId'), revision: state.revision, editing };
      if (action !== 'remove') {
        for (const id of ['driver','name','user','host','identityFile','expectedPeer','claudeAuth','command','cwd','knownHostsFile','acpArgs']) {
          params[id] = value(id);
        }
        if ([...Object.values(params), value('models')].some((v) => typeof v === 'string' && /PRIVATE KEY|-----BEGIN|Bearer\s/i.test(v))) {
          notify('不能填写私钥或令牌，只需密钥文件路径。', 'error');
          return;
        }
        params.models = value('models').split(/[\s,，]+/).filter(Boolean);
        if (!params.name && !editing && params.id === suggested) {
          params.name = el('driver').selectedOptions[0].text.split(' · ')[0] + ' · ' + params.id.split('-').at(-1);
        }
        params.port = Number(value('port'));
        params.proxyPort = Number(value('proxyPort'));
        if (el('workspace').checked) params.workspacePort = Number(value('workspacePort'));
      }
    }
    busy = el('fields').disabled = el('refresh').disabled = el('add').disabled = el('closeLogin').disabled = true;
    notify(['test','connect','select'].includes(action) ? '正在校验出口并探测远端 CLI…' : '正在读取本机设置…');
    try {
      const result = await request(params);
      if (!result?.ok) return notify(result?.message || (login
        ? '添加请求已失效，请回到 Cindy 重新添加账号。' : '未收到插件响应，请确认插件已启用并刷新。'), 'error');
      if (login && (result.connected || action === 'cancel')) {
        el('editor').reset();
        for (const id of ['profiles','editor','closeLogin','add','count']) el(id).hidden = true;
        el('heading').textContent = result.connected ? 'SSH 连接已绑定' : '已取消添加';
        return notify('可以关闭此页，返回 Cindy 查看账号。', 'ok');
      }
      if (action === 'test') {
        return notify('远端 CLI 已响应，模型列表共 ' + result.count + ' 项。' + (login ? '点击「连接并绑定」完成添加。' : '请保存连接后在供应商中绑定账号。'), 'ok');
      }
      state = result;
      display(action === 'save' ? params.id : undefined);
      if (result.published === false) notify('已保存，供应商列表尚未刷新，请稍后再试。', 'error');
      else if (action === 'save') notify('已保存到本机。绑定时只需输入上方的连接 ID。', 'ok');
      else if (action === 'remove') notify('已移除本机连接。', 'ok');
    } finally {
      busy = el('fields').disabled = el('refresh').disabled = el('add').disabled = el('closeLogin').disabled = false;
    }
  }
  async function load() {
    if (login) return run('list');
    try {
      const response = await fetch('/harnesses/open-settings');
      if (response.status !== 405) throw new Error();
      await run('list');
    } catch { notify('请在安装插件的电脑上打开设置，确认 Cindy 支持本机供应商设置。', 'error'); }
  }
  el('refresh').onclick = load;
  el('driver').onchange = el('workspace').onchange = controls;
  el('add').onclick = () => edit();
  el('cancel').onclick = () => display();
  el('test').onclick = () => run('test');
  el('closeLogin').onclick = () => run('cancel');
  el('editor').onsubmit = (e) => { e.preventDefault(); void run(login ? 'connect' : 'save'); };
  el('remove').onclick = () => { el('confirm').hidden = false; };
  el('keep').onclick = () => { el('confirm').hidden = true; };
  el('erase').onclick = () => run('remove');
  el('providers').onclick = async () => {
    const response = await fetch('/harnesses/open-settings', { method: 'POST', body: JSON.stringify({ id: 'claude' }) }).catch(() => null);
    if (!response?.ok) notify('请打开设置 → 供应商 → Remote CLI Bridge，添加账号。');
  };
  void load();
})();
