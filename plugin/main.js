(() => {
  let pending;
  function refresh() {
    pending ??= (async () => {
      const response = await cindy.node.request({ method: 'catalog', params: { includeSetup: true }, timeoutMs: 90000 });
      if (!response.ok || !Array.isArray(response.result)) return false;
      const published = await fetch('/harnesses', { method: 'PUT', body: JSON.stringify({ harnesses: response.result }) });
      return published.ok;
    })().catch(() => false)
      .finally(() => { pending = undefined; });
    return pending;
  }
  cindy.onHostMessage((message) => {
    if (message?.type === 'harnesses-refresh-requested') void refresh();
  });
  const settings = new BroadcastChannel('bridge-settings-v1');
  settings.onmessage = async ({ data }) => {
    if (data?.type !== 'request' || typeof data.id !== 'string'
      || !['list', 'save', 'test', 'remove'].includes(data.params?.action)) return;
    let reply;
    try {
      const response = await cindy.node.request({ method: 'connections', params: data.params, timeoutMs: 90000 });
      if (response.ok) reply = response.result;
      if (reply?.ok && ['save', 'remove'].includes(data.params.action)) {
        await pending;
        reply.published = await refresh();
      }
    } catch {}
    settings.postMessage({ type: 'response', id: data.id, reply });
  };
  // Model inventory learned from a new account becomes visible without reopening the plugin.
  setInterval(() => { void refresh(); }, 30000);
  void refresh();
})();
