(function (root) {
  const settingsSections = [
    { id: 'general', name: 'General', detail: 'Runtime mode and application storage capacity.', admin: false },
    { id: 'security', name: 'Security', detail: 'Two-factor authentication and API tokens for your own account.', admin: false },
    { id: 'notifications', name: 'Notifications', detail: 'Delivery providers, escalation events, and notification evidence.', admin: true },
    { id: 'execution', name: 'Backup execution', detail: 'Source groups, aliases, and concurrent backup limits.', admin: true },
    { id: 'cache', name: 'Cloudflare cache', detail: 'Versioned public assets and copyable Cloudflare cache rules.', admin: true },
    { id: 'maintenance', name: 'Maintenance', detail: 'Updates, database tools, exports, and application maintenance.', admin: false },
    { id: 'access', name: 'Users and access', detail: 'Team accounts, roles, and protected administrator controls.', admin: true },
    { id: 'audit', name: 'Audit log', detail: 'Recorded administrator actions and their supporting evidence.', admin: true }
  ];

  const settingsPanelGroups = {
    'environment-panel': 'general',
    'capacity-panel': 'general',
    'mfa-panel': 'security',
    'api-tokens-panel': 'security',
    'notification-panel': 'notifications',
    'notification-escalation-panel': 'notifications',
    'notification-deliveries-panel': 'notifications',
    'source-groups-panel': 'execution',
    'cache-settings-panel': 'cache',
    'migration-panel': 'maintenance',
    'encryption-keys-panel': 'maintenance',
    'artifact-reconcile-panel': 'maintenance',
    'dependency-tools-panel': 'maintenance',
    'update-panel': 'maintenance',
    'restart-panel': 'maintenance',
    'users-settings-panel': 'access',
    'audit-panel': 'audit'
  };

  function settingsSectionFromUrl(search, role) {
    const requested = new URLSearchParams(search).get('section') || 'general';
    const section = settingsSections.find(item => item.id === requested);
    return section && (!section.admin || role === 'admin') ? section.id : 'general';
  }

  function revealSettingsNavigationLink(workspace, selected) {
    const navigation = workspace.querySelector('.settings-navigation');
    const link = navigation?.querySelector(`[data-settings-section-link="${selected}"]`);
    if (!navigation || !link || navigation.scrollWidth <= navigation.clientWidth) return;

    const bounds = link.getBoundingClientRect();
    const viewportLeft = navigation.getBoundingClientRect().left + navigation.clientLeft;
    const viewportRight = viewportLeft + navigation.clientWidth;
    if (bounds.left < viewportLeft) navigation.scrollLeft -= viewportLeft - bounds.left;
    else if (bounds.right > viewportRight) navigation.scrollLeft += bounds.right - viewportRight;
  }

  function initializeSettingsWorkspace() {
    const view = document.getElementById('view-settings');
    if (!view || document.getElementById('settings-workspace')) return;
    const workspace = document.createElement('div');
    workspace.id = 'settings-workspace';
    workspace.className = 'settings-workspace';
    const navigation = document.createElement('nav');
    navigation.className = 'settings-navigation';
    navigation.setAttribute('aria-label', 'Settings sections');
    const content = document.createElement('div');
    content.className = 'settings-content';

    for (const section of settingsSections) {
      const link = document.createElement('a');
      link.href = `/settings?section=${encodeURIComponent(section.id)}`;
      link.dataset.settingsSectionLink = section.id;
      link.textContent = section.name;
      link.onclick = event => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        const url = new URL(window.location.href);
        url.pathname = '/settings';
        url.searchParams.set('section', section.id);
        url.hash = '';
        window.history.pushState({ view: 'settings', section: section.id }, '', `${url.pathname}${url.search}`);
        const selected = renderSettingsWorkspace({ focus: true });
        if (typeof window.activateSettingsSection === 'function') void window.activateSettingsSection(selected);
      };
      navigation.appendChild(link);

      const pane = document.createElement('section');
      pane.id = `settings-section-${section.id}`;
      pane.className = 'settings-section';
      pane.dataset.settingsSection = section.id;
      pane.setAttribute('aria-labelledby', `settings-heading-${section.id}`);
      pane.hidden = true;
      const heading = document.createElement('h2');
      heading.id = `settings-heading-${section.id}`;
      heading.textContent = section.name;
      heading.tabIndex = -1;
      const description = document.createElement('p');
      description.className = 'hint settings-section-description';
      description.textContent = section.detail;
      pane.append(heading, description);
      content.appendChild(pane);
    }

    workspace.append(navigation, content);
    view.appendChild(workspace);
  }

  let lastRenderedSettingsSection = '';

  function renderSettingsWorkspace(options = {}) {
    initializeSettingsWorkspace();
    const workspace = document.getElementById('settings-workspace');
    if (!workspace) return 'general';
    const role = typeof state === 'undefined' ? 'viewer' : state.role;
    const requested = new URLSearchParams(window.location.search).get('section') || 'general';
    const selected = settingsSectionFromUrl(window.location.search, role);
    if (requested !== selected && window.location.pathname.replace(/\/+$/, '') === '/settings') {
      window.history.replaceState({ view: 'settings', section: selected }, '', `/settings?section=${selected}`);
    }

    for (const [id, group] of Object.entries(settingsPanelGroups)) {
      const panel = document.getElementById(id);
      const pane = document.getElementById(`settings-section-${group}`);
      if (panel && pane && panel.parentElement !== pane) pane.appendChild(panel);
    }
    const legacyGrid = document.querySelector('#view-settings > .settings-grid');
    if (legacyGrid && !legacyGrid.children.length) legacyGrid.remove();
    document.querySelector('#view-settings > .section-jump-nav')?.remove();

    for (const section of settingsSections) {
      const allowed = !section.admin || role === 'admin';
      const pane = document.getElementById(`settings-section-${section.id}`);
      const link = workspace.querySelector(`[data-settings-section-link="${section.id}"]`);
      if (pane) pane.hidden = !allowed || section.id !== selected;
      if (link) {
        link.hidden = !allowed;
        if (allowed && section.id === selected) link.setAttribute('aria-current', 'page');
        else link.removeAttribute('aria-current');
      }
    }
    if (options.focus || selected !== lastRenderedSettingsSection) revealSettingsNavigationLink(workspace, selected);
    lastRenderedSettingsSection = selected;
    if (options.focus) document.getElementById(`settings-heading-${selected}`)?.focus();
    return selected;
  }

  let cacheSettings = null;
  let cacheSettingsRequest = null;

  function showCacheStatus(message, isError = false) {
    const status = document.getElementById('cache-settings-status');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('hidden', !message);
    status.classList.toggle('dependency-warning', isError);
    status.setAttribute('role', isError ? 'alert' : 'status');
  }

  function renderCacheSettings(result) {
    cacheSettings = result;
    const config = result.config;
    const form = document.getElementById('asset-cache-settings-form');
    if (!form || !config) return;
    if (!form.dataset.dirty) {
      document.getElementById('cache-enabled').checked = Boolean(config.enabled);
      document.getElementById('cache-browser-ttl').value = String(config.browserMaxAgeSeconds);
      document.getElementById('cache-edge-ttl').value = String(config.edgeMaxAgeSeconds);
    }

    const assets = document.getElementById('cache-assets-list');
    if (assets) assets.innerHTML = result.assets?.length
      ? `<div class="cache-assets-table-wrap"><table class="cache-assets-table"><thead><tr><th>Asset</th><th>SHA-256</th><th>Size</th><th>Versioned path</th></tr></thead><tbody>${result.assets.map(asset => `<tr><td>${esc(asset.name)}</td><td><code>${esc(asset.sha256)}</code></td><td>${fmtBytes(asset.bytes)}</td><td><code>${esc(asset.path)}</code></td></tr>`).join('')}</tbody></table></div>`
      : '<p class="empty">No JavaScript or CSS assets were found.</p>';

    const rules = document.getElementById('cache-rule-list');
    if (rules) rules.innerHTML = (result.rules || []).map((rule, index) => {
      const text = [
        `Rule: ${rule.name}`,
        `When incoming requests match: ${rule.expression}`,
        `Cache eligibility: ${rule.action}`,
        ...Object.entries(rule.settings || {}).filter(([key]) => key !== 'cacheEligibility').map(([key, value]) => `${key}: ${value}`)
      ].join('\n');
      return `<li class="cache-rule"><div><b>${esc(rule.name)}</b><small>${index === 0 ? 'Create this bypass rule first.' : 'Create this rule after the bypass rule.'}</small></div><label for="cache-rule-${index}">Expression</label><textarea id="cache-rule-${index}" readonly rows="3">${esc(rule.expression)}</textarea><pre class="cache-rule-settings">${esc(text)}</pre><button class="secondary" type="button" data-copy-cache-rule="${index}">Copy rule</button></li>`;
    }).join('') || '<li class="empty">No cache rules are available.</li>';

    const instructions = document.getElementById('cache-instructions');
    if (instructions) instructions.innerHTML = (result.instructions || []).map(item => `<li>${esc(item)}</li>`).join('');
    showCacheStatus(result.cloudflareManaged === false ? 'Cloudflare is not connected. Rules are guidance for you to copy into your Cloudflare zone.' : 'Cache settings loaded.');
  }

  async function loadCacheSettings(options = {}) {
    if (typeof state === 'undefined' || state.role !== 'admin' || typeof window.api !== 'function') return;
    if (cacheSettingsRequest) return cacheSettingsRequest;
    if (cacheSettings && !options.refresh) return cacheSettings;
    showCacheStatus('Loading cache policy and current asset hashes…');
    cacheSettingsRequest = window.api('/api/settings/cache')
      .then(result => { renderCacheSettings(result); return result; })
      .catch(error => { showCacheStatus(error.message || 'Unable to load cache settings.', true); return null; })
      .finally(() => { cacheSettingsRequest = null; });
    return cacheSettingsRequest;
  }

  async function saveCacheSettings(event) {
    event.preventDefault();
    const form = event.currentTarget;
    if (!form.reportValidity()) return;
    const button = document.getElementById('save-cache-settings');
    const body = {
      enabled: document.getElementById('cache-enabled').checked,
      browserMaxAgeSeconds: Number(document.getElementById('cache-browser-ttl').value),
      edgeMaxAgeSeconds: Number(document.getElementById('cache-edge-ttl').value)
    };
    button.disabled = true;
    button.textContent = 'Saving…';
    try {
      const result = await window.api('/api/settings/cache', { method: 'POST', body: JSON.stringify(body) });
      form.dataset.dirty = '';
      renderCacheSettings(result);
      showCacheStatus('Cache policy saved. Versioned responses use the new origin cache headers immediately.');
      if (typeof window.toast === 'function') window.toast('Cache policy saved');
    } catch (error) {
      showCacheStatus(error.message || 'Unable to save cache settings.', true);
    } finally {
      button.disabled = false;
      button.textContent = 'Save cache policy';
    }
  }

  async function copyCacheRule(index) {
    const rule = cacheSettings?.rules?.[Number(index)];
    if (!rule) return;
    const text = [
      `Rule: ${rule.name}`,
      `When incoming requests match: ${rule.expression}`,
      `Cache eligibility: ${rule.action}`,
      ...Object.entries(rule.settings || {}).filter(([key]) => key !== 'cacheEligibility').map(([key, value]) => `${key}: ${value}`)
    ].join('\n');
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
      else {
        const field = document.createElement('textarea');
        field.value = text;
        field.setAttribute('readonly', '');
        field.style.position = 'fixed';
        field.style.opacity = '0';
        document.body.appendChild(field);
        field.select();
        const copied = document.execCommand('copy');
        field.remove();
        if (!copied) throw new Error('Clipboard access is unavailable');
      }
      if (typeof window.toast === 'function') window.toast('Cloudflare rule copied');
    } catch {
      if (typeof window.toast === 'function') window.toast('Could not access the clipboard. Select and copy the rule text.', true);
    }
  }

  function initializeCacheSettings() {
    if (document.body.dataset.cacheSettingsBound) return;
    document.body.dataset.cacheSettingsBound = '1';
    const form = document.getElementById('asset-cache-settings-form');
    form?.addEventListener('input', () => { form.dataset.dirty = '1'; });
    form?.addEventListener('change', () => { form.dataset.dirty = '1'; });
    form?.addEventListener('submit', event => void saveCacheSettings(event));
    document.getElementById('refresh-cache-settings')?.addEventListener('click', () => void loadCacheSettings({ refresh: true }));
    document.getElementById('cache-rule-list')?.addEventListener('click', event => {
      const button = event.target.closest('[data-copy-cache-rule]');
      if (button) void copyCacheRule(button.dataset.copyCacheRule);
    });
  }

  // Administrators without two-factor authentication see a persistent prompt; when MFA_REQUIRED_FOR_ADMINS
  // is on, administrator actions stay blocked on the server until they enrol.
  function mfaPrompt(me) {
    if (!me || me.role !== 'admin' || me.mfaEnabled) return null;
    if (me.mfaEnrolmentRequired) return { level: 'required', title: 'Set up two-factor authentication to continue', message: 'This server requires two-factor authentication for administrators. Administrator actions stay blocked until you enrol under Settings, Security.' };
    return { level: 'warning', title: 'Protect your administrator account with two-factor authentication', message: 'Anyone with your password can sign in today. Add an authenticator app under Settings, Security.' };
  }

  function renderMfaBanner(me) {
    const banner = document.getElementById('mfa-banner');
    if (!banner) return;
    const prompt = mfaPrompt(me);
    banner.classList.toggle('hidden', !prompt);
    banner.innerHTML = prompt
      ? `<div class="callout mfa-prompt ${prompt.level === 'required' ? 'encryption-warning' : ''}" role="${prompt.level === 'required' ? 'alert' : 'status'}"><b>${esc(prompt.title)}</b><br>${esc(prompt.message)}<div class="form-actions"><a class="secondary" href="/settings?section=security" data-mfa-open-settings>Set up two-factor authentication</a></div></div>`
      : '';
    banner.querySelector('[data-mfa-open-settings]')?.addEventListener('click', event => {
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      window.history.pushState({ view: 'settings', section: 'security' }, '', '/settings?section=security');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
  }

  // The audit integrity label comes only from the server's chain verification; the browser never computes it.
  function auditIntegritySummary(report) {
    if (!report || typeof report !== 'object') return { tone: 'neutral', label: 'Integrity not checked', detail: 'The server did not return a chain verification.' };
    const preChain = Number(report.preChainRows || 0);
    const preChainNote = preChain ? ` ${preChain} older event${preChain === 1 ? '' : 's'} from before the chain started are covered by one digest; their history before the upgrade cannot be proven.` : '';
    if (report.status === 'intact') return { tone: 'positive', label: 'Chain intact', detail: `${Number(report.chainedRows || 0)} chained event${Number(report.chainedRows) === 1 ? '' : 's'} verified by the server.${preChainNote}` };
    const broken = report.firstBroken || {};
    const where = broken.sequence ? `event #${broken.sequence}${broken.action ? ` (${broken.action})` : ''}` : 'the chain start';
    return { tone: 'danger', label: 'Chain broken', detail: `First broken link at ${where}: ${broken.message || broken.reason || 'unknown reason'}` };
  }

  // Builds the export request; dates are YYYY-MM-DD from date inputs and may be empty.
  function auditExportUrl(format, from, to) {
    const params = new URLSearchParams({ format: format === 'csv' ? 'csv' : 'json' });
    if (from) params.set('from', String(from));
    if (to) params.set('to', String(to));
    return `/api/settings/audit/export?${params.toString()}`;
  }

  let mfaState = null;
  let mfaEnrolment = null;
  let mfaRecoveryCodes = null;

  function mfaField(id, label, type, extra = '') {
    return `<div class="field"><label for="${id}">${label}</label><input id="${id}" type="${type}" ${extra} /></div>`;
  }

  function renderMfaPanel() {
    const content = document.getElementById('mfa-content');
    const badge = document.getElementById('mfa-state-badge');
    if (!content) return;
    if (badge) {
      badge.textContent = mfaState ? (mfaState.enabled ? 'On' : 'Off') : 'Checking';
      badge.className = `tag ${mfaState?.enabled ? 'tag-success' : ''}`.trim();
    }
    if (!mfaState) { content.innerHTML = '<p class="empty">Loading two-factor status…</p>'; return; }
    if (mfaRecoveryCodes) {
      content.innerHTML = `<div class="callout" role="status"><b>Two-factor authentication is on.</b> Save these recovery codes now. Each one works once if you lose your device, and they are not shown again.</div><ol class="mfa-recovery-codes">${mfaRecoveryCodes.map(code => `<li><code>${esc(code)}</code></li>`).join('')}</ol><div class="form-actions"><button type="button" class="secondary" data-mfa-action="copy-codes">Copy codes</button><button type="button" class="primary" data-mfa-action="codes-saved">I saved these codes</button></div>`;
      return;
    }
    if (mfaState.enabled) {
      content.innerHTML = `<p class="hint">Sign-in asks for a code from your authenticator app after your password. Enabled ${esc(typeof fmtDate === 'function' ? fmtDate(mfaState.enabledAt) : mfaState.enabledAt)}. Unused recovery codes: <b>${Number(mfaState.recoveryCodesRemaining || 0)}</b>.</p>${mfaState.recoveryCodesRemaining <= 2 ? '<div class="callout">Few recovery codes are left. Turn two-factor authentication off and on again to get a new set.</div>' : ''}<form id="mfa-disable-form" class="settings-form"><h4>Turn off two-factor authentication</h4><div class="form-grid">${mfaField('mfa-disable-password', 'Current password', 'password', 'autocomplete="current-password" required')}${mfaField('mfa-disable-code', 'Authenticator or recovery code', 'text', 'autocomplete="one-time-code" required maxlength="32"')}</div>${mfaState.required ? '<p class="hint">This server requires two-factor authentication for administrators. Administrator actions are blocked until you enrol again.</p>' : ''}<div class="form-actions"><button type="submit" class="secondary" id="mfa-disable-submit">Turn off</button></div></form>`;
      return;
    }
    if (mfaEnrolment) {
      content.innerHTML = `<ol class="guide-steps"><li><b>Add the account to your authenticator app</b><span>Enter this key manually (time-based, 6 digits, 30 seconds), or open the link on a device that has an authenticator app.</span></li></ol><div class="field"><label for="mfa-secret">Setup key</label><input id="mfa-secret" readonly value="${esc(mfaEnrolment.secret.replace(/(.{4})/g, '$1 ').trim())}" /></div><p class="hint">Account: <b>${esc(mfaEnrolment.account)}</b> · Issuer: <b>${esc(mfaEnrolment.issuer)}</b> · <a href="${esc(mfaEnrolment.otpauthUri)}">Open in authenticator app</a></p><form id="mfa-confirm-form" class="settings-form"><div class="form-grid">${mfaField('mfa-confirm-code', 'Code from the app', 'text', 'inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" required')}</div><div class="form-actions"><button type="button" class="secondary" data-mfa-action="cancel-enrolment">Cancel</button><button type="submit" class="primary" id="mfa-confirm-submit">Turn on</button></div></form>`;
      document.getElementById('mfa-confirm-code')?.focus();
      return;
    }
    content.innerHTML = `<p class="hint">Two-factor authentication is off. After you turn it on, sign-in asks for a 6-digit code from an authenticator app after your password.</p>${mfaState.required ? '<div class="callout encryption-warning" role="alert">This server requires two-factor authentication for administrators.</div>' : ''}<form id="mfa-start-form" class="settings-form"><div class="form-grid">${mfaField('mfa-start-password', 'Current password', 'password', 'autocomplete="current-password" required')}</div><div class="form-actions"><button type="submit" class="primary" id="mfa-start-submit">Set up two-factor authentication</button></div></form>`;
  }

  async function loadMfaSettings() {
    if (typeof window.api !== 'function') return;
    try { mfaState = await window.api('/api/auth/mfa'); } catch (error) { mfaState = null; if (typeof window.toast === 'function') window.toast(error.message || 'Unable to load two-factor status', true); }
    renderMfaPanel();
  }

  async function submitMfa(event) {
    const form = event.target;
    if (!form || !['mfa-start-form', 'mfa-confirm-form', 'mfa-disable-form'].includes(form.id)) return;
    event.preventDefault();
    if (!form.reportValidity()) return;
    const button = form.querySelector('button[type="submit"]');
    const label = button?.textContent;
    if (button) { button.disabled = true; button.textContent = 'Checking…'; }
    try {
      if (form.id === 'mfa-start-form') {
        mfaEnrolment = await window.api('/api/auth/mfa/enrol', { method: 'POST', body: JSON.stringify({ password: document.getElementById('mfa-start-password').value }) });
      } else if (form.id === 'mfa-confirm-form') {
        const result = await window.api('/api/auth/mfa/confirm', { method: 'POST', body: JSON.stringify({ code: document.getElementById('mfa-confirm-code').value.replace(/\s/g, '') }) });
        mfaEnrolment = null;
        mfaRecoveryCodes = result.recoveryCodes || [];
        mfaState = await window.api('/api/auth/mfa');
        if (typeof window.toast === 'function') window.toast('Two-factor authentication is on');
      } else {
        await window.api('/api/auth/mfa/disable', { method: 'POST', body: JSON.stringify({ password: document.getElementById('mfa-disable-password').value, code: document.getElementById('mfa-disable-code').value }) });
        mfaState = await window.api('/api/auth/mfa');
        if (typeof window.toast === 'function') window.toast('Two-factor authentication is off');
      }
      renderMfaPanel();
      if (typeof window.refreshMfaPrompt === 'function') void window.refreshMfaPrompt();
    } catch (error) {
      if (typeof window.toast === 'function') window.toast(error.message || 'Unable to continue', true);
      if (button) { button.disabled = false; button.textContent = label; }
    }
  }

  async function handleMfaAction(event) {
    const button = event.target.closest('[data-mfa-action]');
    if (!button) return;
    const action = button.dataset.mfaAction;
    if (action === 'cancel-enrolment') { mfaEnrolment = null; renderMfaPanel(); }
    if (action === 'codes-saved') { mfaRecoveryCodes = null; renderMfaPanel(); }
    if (action === 'copy-codes' && mfaRecoveryCodes) {
      try { await navigator.clipboard.writeText(mfaRecoveryCodes.join('\n')); if (typeof window.toast === 'function') window.toast('Recovery codes copied'); }
      catch { if (typeof window.toast === 'function') window.toast('Could not access the clipboard. Write the codes down instead.', true); }
    }
  }

  function initializeMfaSettings() {
    if (document.body.dataset.mfaSettingsBound) return;
    const content = document.getElementById('mfa-content');
    if (!content) return;
    document.body.dataset.mfaSettingsBound = '1';
    content.addEventListener('submit', event => void submitMfa(event));
    content.addEventListener('click', event => void handleMfaAction(event));
  }

  // API tokens: created with the current password, shown once, listed and revoked here. The server enforces every rule;
  // these helpers only decide what the panel offers.
  const apiTokenScopeLabels = { read: 'Read: view only', operate: 'Operate: run backups and restores', admin: 'Admin: full administrator access' };
  const apiTokenRevokedReasons = { password_changed: 'password changed', revoked: '' };
  let apiTokenState = null;
  let apiTokenCreated = null;

  function apiTokenScopeLabel(scope) { return apiTokenScopeLabels[scope] || String(scope || ''); }

  function apiTokenStatusBadge(item) {
    if (item.status === 'active') return { label: 'Active', tone: 'tag-success' };
    if (item.status === 'expired') return { label: 'Expired', tone: '' };
    const reason = apiTokenRevokedReasons[item.revokedReason] || '';
    return { label: reason ? `Revoked (${reason})` : 'Revoked', tone: 'tag-danger' };
  }

  // Owners revoke their own tokens; administrators revoke other users' tokens, another administrator's only as the first administrator.
  function apiTokenCanRevoke(item, me) {
    if (!item || item.status === 'revoked') return false;
    if (item.isOwn) return true;
    if (!me || me.role !== 'admin') return false;
    return item.ownerRole !== 'admin' || Boolean(me.isPrimary);
  }

  function apiTokenDate(value) {
    if (!value) return 'Never';
    return typeof fmtDate === 'function' ? fmtDate(value) : String(value);
  }

  function renderApiTokensPanel() {
    const content = document.getElementById('api-tokens-content');
    if (!content) return;
    if (!apiTokenState) { content.innerHTML = '<p class="empty">Loading API tokens…</p>'; return; }
    const me = { role: typeof state === 'undefined' ? 'viewer' : state.role, isPrimary: typeof state !== 'undefined' && Boolean(state.isPrimary) };
    const showOwner = me.role === 'admin';
    const created = apiTokenCreated
      ? `<div class="callout" role="status"><b>Token created. Copy it now: it is not shown again.</b><div class="field"><label for="api-token-value">${esc(apiTokenCreated.name)} (${esc(apiTokenScopeLabel(apiTokenCreated.scope))})</label><input id="api-token-value" readonly value="${esc(apiTokenCreated.token)}" /></div><div class="form-actions"><button type="button" class="secondary" data-api-token-action="copy">Copy token</button><button type="button" class="primary" data-api-token-action="dismiss">I stored the token</button></div></div>`
      : '';
    const rows = apiTokenState.items.map(item => {
      const badge = apiTokenStatusBadge(item);
      const revoke = apiTokenCanRevoke(item, me) ? `<button type="button" class="small-button danger" data-api-token-action="revoke" data-api-token-id="${esc(item.id)}" data-api-token-name="${esc(item.name)}">Revoke</button>` : '';
      return `<tr><td><b>${esc(item.name)}</b><br><code>${esc(item.tokenPrefix)}…</code></td>${showOwner ? `<td>${esc(item.username)}</td>` : ''}<td>${esc(apiTokenScopeLabel(item.scope))}</td><td>${esc(apiTokenDate(item.createdAt))}</td><td>${esc(apiTokenDate(item.expiresAt))}</td><td>${esc(apiTokenDate(item.lastUsedAt))}${item.lastUsedIp ? `<br><small>${esc(item.lastUsedIp)}</small>` : ''}</td><td><span class="tag ${badge.tone}">${esc(badge.label)}</span></td><td>${revoke}</td></tr>`;
    }).join('');
    const table = apiTokenState.items.length
      ? `<div class="table-wrap"><table><thead><tr><th scope="col">Name</th>${showOwner ? '<th scope="col">Owner</th>' : ''}<th scope="col">Scope</th><th scope="col">Created</th><th scope="col">Expires</th><th scope="col">Last used</th><th scope="col">Status</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<p class="empty">No API tokens yet.</p>';
    const scopes = apiTokenState.allowedScopes || [];
    const maxDays = Number(apiTokenState.maxLifetimeDays || 90);
    const form = `<form id="api-token-create-form" class="settings-form"><h4>Create a token</h4><p class="hint">Send it as <code>Authorization: Bearer vbt_…</code>. A token never has more access than your role, even if your role is lowered later. It cannot manage users, tokens or two-factor settings, or open the live event stream.</p><div class="form-grid">${mfaField('api-token-name', 'Name', 'text', 'maxlength="60" required autocomplete="off"')}<div class="field"><label for="api-token-scope">Scope</label><select id="api-token-scope" required>${scopes.map(scope => `<option value="${esc(scope)}">${esc(apiTokenScopeLabel(scope))}</option>`).join('')}</select></div>${mfaField('api-token-days', `Expires after (days, 1-${maxDays})`, 'number', `min="1" max="${maxDays}" value="${Math.min(30, maxDays)}" required`)}${mfaField('api-token-password', 'Current password', 'password', 'autocomplete="current-password" required')}</div><div class="form-actions"><button type="submit" class="primary" id="api-token-create-submit">Create token</button></div></form>`;
    content.innerHTML = `${created}${table}${form}`;
    if (apiTokenCreated) document.getElementById('api-token-value')?.select();
  }

  async function loadApiTokens() {
    if (typeof window.api !== 'function') return;
    try { apiTokenState = await window.api('/api/auth/tokens'); } catch (error) { apiTokenState = null; if (typeof window.toast === 'function') window.toast(error.message || 'Unable to load API tokens', true); }
    renderApiTokensPanel();
  }

  async function submitApiToken(event) {
    const form = event.target;
    if (!form || form.id !== 'api-token-create-form') return;
    event.preventDefault();
    const button = document.getElementById('api-token-create-submit');
    if (button) button.disabled = true;
    try {
      apiTokenCreated = await window.api('/api/auth/tokens', { method: 'POST', body: JSON.stringify({ name: document.getElementById('api-token-name').value, scope: document.getElementById('api-token-scope').value, expiresInDays: Number(document.getElementById('api-token-days').value), password: document.getElementById('api-token-password').value }) });
      apiTokenState = await window.api('/api/auth/tokens');
      renderApiTokensPanel();
    } catch (error) {
      if (typeof window.toast === 'function') window.toast(error.message || 'Unable to create the token', true);
      if (button) button.disabled = false;
    }
  }

  async function handleApiTokenAction(event) {
    const button = event.target.closest('[data-api-token-action]');
    if (!button) return;
    const action = button.dataset.apiTokenAction;
    if (action === 'dismiss') { apiTokenCreated = null; renderApiTokensPanel(); }
    if (action === 'copy' && apiTokenCreated) {
      try { await navigator.clipboard.writeText(apiTokenCreated.token); if (typeof window.toast === 'function') window.toast('Token copied'); }
      catch { if (typeof window.toast === 'function') window.toast('Copy failed. Select the token and copy it manually.', true); }
    }
    if (action === 'revoke') {
      const name = button.dataset.apiTokenName || 'this token';
      const message = `Revoke ${name}? Clients using it stop working at once. This cannot be undone.`;
      const confirmed = typeof appDialog === 'function' ? await appDialog({ title: 'Revoke API token', message, confirmText: 'Revoke', danger: true }) : window.confirm(message);
      if (!confirmed) return;
      button.disabled = true;
      try {
        await window.api(`/api/auth/tokens/${encodeURIComponent(button.dataset.apiTokenId)}/revoke`, { method: 'POST' });
        if (typeof window.toast === 'function') window.toast('Token revoked');
        await loadApiTokens();
      } catch (error) {
        if (typeof window.toast === 'function') window.toast(error.message || 'Unable to revoke the token', true);
        button.disabled = false;
      }
    }
  }

  function initializeApiTokenSettings() {
    if (document.body.dataset.apiTokenSettingsBound) return;
    const content = document.getElementById('api-tokens-content');
    if (!content) return;
    document.body.dataset.apiTokenSettingsBound = '1';
    content.addEventListener('submit', event => void submitApiToken(event));
    content.addEventListener('click', event => void handleApiTokenAction(event));
  }

  // Encryption keys: key IDs and states only; the server never returns key values.
  let encryptionKeyState = null;
  const encryptionKeySources = { file: 'Keyring file', env: 'APP_ENCRYPTION_KEYS', legacy: 'Original key' };

  function encryptionKeysMarkup(data, me) {
    if (!data) return '<p class="empty">Encryption key status could not be loaded.</p>';
    const date = value => value ? esc(new Date(value).toLocaleString()) : '—';
    const check = data.check && data.check.status === 'error'
      ? `<div class="callout encryption-warning" role="alert"><b>Encryption key problem</b><br>${esc(data.check.message)}</div>`
      : `<p class="hint">${esc(data.check ? data.check.message : '')}${data.check && data.check.checkedRecords ? ` (${esc(data.check.checkedRecords)} values checked)` : ''}</p>`;
    const rows = (data.keys || []).map(key => `<tr><td><code>${esc(key.kid)}</code>${key.original ? ' <small class="hint">original</small>' : ''}</td><td><span class="tag ${key.status === 'active' ? 'tag-success' : ''}">${key.status === 'active' ? 'Active' : 'Retired'}</span></td><td>${esc(encryptionKeySources[key.source] || key.source)}</td><td>${date(key.createdAt)}</td><td>${key.status === 'retired' ? date(key.retiredAt) : '—'}</td><td>${esc(key.records)}</td></tr>`).join('');
    const table = `<div class="table-wrap"><table><caption class="sr-only">Encryption keys</caption><thead><tr><th scope="col">Key ID</th><th scope="col">State</th><th scope="col">Stored in</th><th scope="col">Created</th><th scope="col">Retired</th><th scope="col">Values</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    const last = data.lastRotation ? `<p class="hint">Last rotation: ${date(data.lastRotation.at)}${data.lastRotation.by ? ` by ${esc(data.lastRotation.by)}` : ''}.</p>` : '<p class="hint">The key has not been rotated yet.</p>';
    const retiredNote = '<p class="hint">Retired keys only decrypt. Keep them until no retained backup file was encrypted with them: encrypted backup files cannot be re-encrypted and need the key they were written with.</p>';
    const envNote = data.mode === 'env' ? '<p class="hint">Keys come from <code>APP_ENCRYPTION_KEYS</code>, so VaultBack does not generate one. To rotate, put a new key first in <code>APP_ENCRYPTION_KEYS</code>, keep the old keys after it, restart, then re-encrypt here.</p>' : '';
    let form;
    if (!me || !me.isPrimary) form = '<p class="hint">Only the first administrator can rotate the encryption key.</p>';
    else form = `<form id="encryption-rotate-form" class="settings-form"><h4>${data.mode === 'env' ? 'Re-encrypt stored credentials' : 'Rotate the encryption key'}</h4><p class="hint">${data.mode === 'env' ? 'Re-encrypts every stored credential with the first key in APP_ENCRYPTION_KEYS.' : 'Generates a new key, makes it active and re-encrypts every stored credential in one step. The previous key stays in the keyring as retired.'} VaultBack copies the current key files to <code>key-backups/</code> in the data directory first. Back up that folder, the keyring and the database together afterwards: losing a key loses every credential encrypted with it.</p><div class="form-grid">${mfaField('encryption-rotate-password', 'Current password', 'password', 'autocomplete="current-password" required')}${mfaField('encryption-rotate-confirmation', 'Type ROTATE ENCRYPTION KEY to confirm', 'text', 'autocomplete="off" spellcheck="false" required placeholder="ROTATE ENCRYPTION KEY"')}</div><div class="form-actions"><button type="submit" class="primary" id="encryption-rotate-submit">${data.mode === 'env' ? 'Re-encrypt credentials' : 'Rotate key'}</button></div></form>`;
    return `${check}${table}${last}${retiredNote}${envNote}${form}`;
  }

  function renderEncryptionKeysPanel() {
    const content = document.getElementById('encryption-keys-content');
    if (!content) return;
    content.innerHTML = encryptionKeysMarkup(encryptionKeyState, { isPrimary: typeof state !== 'undefined' && Boolean(state.isPrimary) });
  }

  async function loadEncryptionKeys() {
    if (typeof window.api !== 'function' || typeof state === 'undefined' || state.role !== 'admin') return;
    try { encryptionKeyState = await window.api('/api/settings/encryption'); } catch (error) { encryptionKeyState = null; if (typeof window.toast === 'function') window.toast(error.message || 'Unable to load encryption keys', true); }
    renderEncryptionKeysPanel();
  }

  async function submitEncryptionRotation(event) {
    const form = event.target;
    if (!form || form.id !== 'encryption-rotate-form') return;
    event.preventDefault();
    const confirmation = document.getElementById('encryption-rotate-confirmation').value.trim();
    if (confirmation !== 'ROTATE ENCRYPTION KEY') { window.toast('Type ROTATE ENCRYPTION KEY to confirm', true); return; }
    const button = document.getElementById('encryption-rotate-submit');
    if (button) button.disabled = true;
    try {
      const result = await window.api('/api/settings/encryption/rotate', { method: 'POST', body: JSON.stringify({ currentPassword: document.getElementById('encryption-rotate-password').value, confirmation }) });
      window.toast(`${result.message} Key files were backed up to ${result.backupDirectory}.`);
      await loadEncryptionKeys();
    } catch (error) {
      window.toast(error.message || 'The encryption key was not rotated', true);
      if (button) button.disabled = false;
    }
  }

  function initializeEncryptionKeySettings() {
    if (document.body.dataset.encryptionKeySettingsBound) return;
    const content = document.getElementById('encryption-keys-content');
    if (!content) return;
    document.body.dataset.encryptionKeySettingsBound = '1';
    content.addEventListener('submit', event => void submitEncryptionRotation(event));
  }

  function activateSettingsSection(section) {
    initializeCacheSettings();
    initializeMfaSettings();
    initializeApiTokenSettings();
    initializeEncryptionKeySettings();
    if (section === 'cache') void loadCacheSettings();
    if (section === 'security') { void loadMfaSettings(); void loadApiTokens(); }
    if (section === 'maintenance') void loadEncryptionKeys();
    if (typeof root.loadSettingsSection === 'function') void root.loadSettingsSection(section);
  }

  root.initializeSettingsWorkspace = initializeSettingsWorkspace;
  root.renderSettingsWorkspace = renderSettingsWorkspace;
  root.activateSettingsSection = activateSettingsSection;
  root.loadCacheSettings = loadCacheSettings;
  root.renderCacheSettings = renderCacheSettings;
  root.renderMfaBanner = renderMfaBanner;
  root.loadMfaSettings = loadMfaSettings;
  root.loadApiTokens = loadApiTokens;
  root.loadEncryptionKeys = loadEncryptionKeys;
  root.auditIntegritySummary = auditIntegritySummary;
  root.auditExportUrl = auditExportUrl;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { settingsSectionFromUrl, settingsSections, settingsPanelGroups, mfaPrompt, auditIntegritySummary, auditExportUrl, apiTokenStatusBadge, apiTokenCanRevoke, apiTokenScopeLabel, encryptionKeysMarkup };
  }
})(typeof window === 'undefined' ? globalThis : window);
