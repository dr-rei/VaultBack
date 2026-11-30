(function (root) {
  function snapshotFingerprint(value) {
    try { return JSON.stringify(value); } catch { return ''; }
  }

  function createLiveRefreshCoordinator() {
    const running = new Map();
    const pending = new Map();
    return {
      schedule(key, run, isRelevant = () => true) {
        if (running.has(key)) {
          pending.set(key, { run, isRelevant });
          return running.get(key);
        }
        const task = Promise.resolve().then(run).finally(() => {
          running.delete(key);
          const next = pending.get(key);
          pending.delete(key);
          if (next && next.isRelevant()) void this.schedule(key, next.run, next.isRelevant);
        });
        running.set(key, task);
        return task;
      },
      clear() {
        pending.clear();
      }
    };
  }

  function createLiveOrchestrator(dependencies) {
    const refreshes = createLiveRefreshCoordinator();
    let executionsFingerprint = null;
    let notificationFingerprint = null;

    function onExecutions(payload) {
      if (!payload || !Array.isArray(payload.items)) return false;
      const fingerprint = snapshotFingerprint(payload);
      if (fingerprint === executionsFingerprint) return false;
      executionsFingerprint = fingerprint;
      const view = dependencies.getView();
      if (view === 'runs') {
        const query = dependencies.getHistoryQuery();
        if (query.page === 1 && !query.status) dependencies.applyExecutionSnapshot(payload);
        else refreshes.schedule('history', dependencies.refreshHistory, () => dependencies.getView() === 'runs');
        if (dependencies.hasSelectedExecution()) refreshes.schedule('execution-detail', dependencies.refreshDetail, () => dependencies.getView() === 'runs' && dependencies.hasSelectedExecution());
      } else if (view === 'dashboard') {
        refreshes.schedule('active-executions', dependencies.refreshActive, () => dependencies.getView() === 'dashboard');
      }
      return true;
    }

    function onNotificationDeliveries(payload) {
      if (dependencies.getRole() !== 'admin' || !payload || !Array.isArray(payload.items)) return false;
      const fingerprint = snapshotFingerprint(payload);
      if (fingerprint === notificationFingerprint) return false;
      notificationFingerprint = fingerprint;
      dependencies.storeNotificationDeliveries(payload);
      if (dependencies.getView() === 'settings' && dependencies.getSettingsSection() === 'notifications') dependencies.renderNotificationDeliveries(payload);
      return true;
    }

    return {
      onConnected() {
        executionsFingerprint = null;
        notificationFingerprint = null;
      },
      onExecutions,
      onNotificationDeliveries,
      clearPendingRefreshes: () => refreshes.clear()
    };
  }

  // Label for the live-update indicators (header chip, Live processes view and modal). Only an open
  // stream is "Live updates"; a dropped stream says so instead of implying the data is current.
  // connection: { status: 'connecting' | 'live' | 'reconnecting' | 'stale', since: epoch ms when it dropped }.
  function liveConnectionStatus(connection, activeCount, formatTime) {
    const status = connection && connection.status;
    const active = Number(activeCount || 0);
    if (status === 'live') return { state: 'live', text: active ? `${active} active · live updates` : 'Live updates' };
    if (status === 'reconnecting') return { state: 'reconnecting', text: 'Reconnecting…' };
    if (status === 'stale') {
      const since = connection.since ? formatTime(connection.since) : '';
      return { state: 'stale', text: since ? `Stale since ${since}` : 'Live updates stopped' };
    }
    return { state: 'connecting', text: 'Connecting…' };
  }

  const api = { snapshotFingerprint, createLiveRefreshCoordinator, createLiveOrchestrator, liveConnectionStatus };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VaultBackLive = api;
})(typeof window === 'undefined' ? globalThis : window);
