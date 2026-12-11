(() => {
  let pending;
  function refresh() {
    pending ??= (async () => {
      const response = await cindy.node.request({ method: 'catalog', params: {}, timeoutMs: 90000 });
      if (!response.ok || !Array.isArray(response.result)) return;
      await fetch('/harnesses', { method: 'PUT', body: JSON.stringify({ harnesses: response.result }) });
    })().catch(() => console.error('Could not update remote CLI profiles.'))
      .finally(() => { pending = undefined; });
    return pending;
  }
  cindy.onHostMessage((message) => {
    if (message?.type === 'harnesses-refresh-requested') void refresh();
  });
  // Model inventory learned from a new account becomes visible without reopening the plugin.
  setInterval(() => { void refresh(); }, 30000);
  void refresh();
})();
