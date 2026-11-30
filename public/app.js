const state = { csrf: '', userId: '', isPrimary: false, version: '', connections: [], recoveryConnections: [], storage: [], storageHealth: [], jobs: [], pageData: { connections: [], storage: [], jobs: [], runs: [] }, dashboard: { runs: [], runsMeta: {} }, backupActivity: null, operationsProcessesAt: null, recovery: null, processes: [], sessions: [], sessionInfo: null, audit: { items: [], total: 0, page: 1, pageSize: 25, pageCount: 1 }, currentView: 'dashboard', dependencies: null, toolDiagnostics: null, toolDiagnosticsLoadedAt: 0, encryption: null, role: 'viewer', capacity: [], setupStatus: null, notifications: null, notificationDeliveries: null, environment: null, update: null, users: [], list: { connections: { page: 1, pageSize: 25, search: '' }, storage: { page: 1, pageSize: 25, search: '' }, jobs: { page: 1, pageSize: 25, search: '' }, runs: { page: 1, pageSize: 25, search: '', status: '' }, users: { page: 1, pageSize: 25, search: '' }, sessions: { page: 1, pageSize: 25 } }, meta: {} };
let liveProcessTimer = null;
var updateCheckTimer = null;
var updateCheckInFlight = false;
var updateInstallInFlight = false;
let realtimeSource = null;
let liveOrchestrator = null;
const settingsLoadRequests = new Map();
let auditLoaded = false;
var vaultbackCollectionEndpoints = { connections: '/api/connections', storage: '/api/storage', jobs: '/api/jobs', runs: '/api/runs', users: '/api/auth/users' };
var vaultbackSearchTimers = {};
var vaultbackJobRunPages = {};
var vaultbackDownloadWaiters = {};
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
document.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('#new-user, #cancel-user, #save-user') : null;
  if (!target) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (target.id === 'new-user') openUserModal();
  else if (target.id === 'cancel-user') void requestDialogClose($('#user-form'), 'cancel');
  else void saveUser();
}, true);
const fmtDate = (v) => v ? new Date(v).toLocaleString([], { dateStyle:'medium', timeStyle:'short' }) : '—';
const fmtBytes = (n) => !n ? '—' : n < 1024*1024 ? `${Math.round(n/1024)} KB` : `${(n/1024/1024).toFixed(1)} MB`;
function updateThemeButton() {
  const theme = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  const toggle = $('#theme-toggle');
  if (!toggle) return;
  // Fixed name ("Dark mode"); aria-pressed carries the state, so name and state never disagree.
  toggle.setAttribute('aria-pressed', String(theme === 'dark'));
  toggle.setAttribute('aria-label', 'Dark mode');
  toggle.title = 'Dark mode';
}
function setTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  document.cookie = `vb_theme=${next}; Max-Age=31536000; Path=/; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
  updateThemeButton();
}
// One toast at a time. Success messages go to a role=status region and hide after a few seconds;
// errors go to a role=alert region and stay until dismissed or replaced. A new toast clears the
// previous timer, so an earlier success cannot hide a later error.
let toastTimer = null;
const TOAST_SUCCESS_MS = 5000;
function dismissToast() {
  clearTimeout(toastTimer);
  toastTimer = null;
  const el = $('#toast');
  if (!el) return;
  el.className = 'toast';
  const status = $('#toast-status');
  const alert = $('#toast-alert');
  if (status) status.textContent = '';
  if (alert) alert.textContent = '';
}
function toast(message, error = false) {
  const el = $('#toast');
  if (!el) return;
  clearTimeout(toastTimer);
  toastTimer = null;
  const text = String(message ?? '');
  const status = $('#toast-status');
  const alert = $('#toast-alert');
  if (status) status.textContent = error ? '' : text;
  if (alert) alert.textContent = error ? text : '';
  el.className = `toast show${error ? ' error' : ''}`;
  if (!error) toastTimer = setTimeout(dismissToast, TOAST_SUCCESS_MS);
}
if ($('#toast-close')) $('#toast-close').onclick = dismissToast;
function setButtonBusy(button, busy, label='Working…') {
  if (!button) return;
  if (busy) {
    if (button.dataset.busy === 'true') return;
    button.dataset.busy = 'true';
    button.dataset.busyOriginal = button.innerHTML;
    button.dataset.busyDisabled = button.disabled ? 'true' : 'false';
    button.disabled = true;
    button.setAttribute('aria-busy', 'true');
    button.classList.add('is-busy');
    button.innerHTML = `<span class="button-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
    return;
  }
  if (button.dataset.busy !== 'true') return;
  button.innerHTML = button.dataset.busyOriginal || button.innerHTML;
  button.disabled = button.dataset.busyDisabled === 'true';
  button.removeAttribute('aria-busy');
  button.classList.remove('is-busy');
  delete button.dataset.busy;
  delete button.dataset.busyOriginal;
  delete button.dataset.busyDisabled;
}
async function withButtonBusy(button, task, label='Working…') {
  if (!button || button.dataset.busy === 'true' || button.disabled) return;
  setButtonBusy(button, true, label);
  try { return await task(); } finally { setButtonBusy(button, false); }
}
let appDialogSequence=0;
function appDialog({title='Please confirm',message='',confirmText='Continue',cancelText='Cancel',danger=false,showCancel=true,requireText=''}={}){return new Promise(resolve=>{const root=$('#modal-root');if(!root)return resolve(false);const id=`app-dialog-${++appDialogSequence}`;root.insertAdjacentHTML('beforeend',`<section id="${id}" class="confirm-dialog" role="alertdialog" aria-modal="true" aria-labelledby="${id}-title" aria-describedby="${id}-message"><div class="confirm-dialog-card"><div class="confirm-dialog-mark ${danger?'danger':''}">${danger?'!':'?'}</div><div class="confirm-dialog-copy"><h3 id="${id}-title">${esc(title)}</h3><p id="${id}-message">${esc(message)}</p>${requireText?`<div class="field confirm-dialog-typed"><label for="${id}-typed">Type <b>${esc(requireText)}</b> to confirm</label><input id="${id}-typed" class="confirm-dialog-input" type="text" autocomplete="off" spellcheck="false"></div>`:''}</div><div class="confirm-dialog-actions">${showCancel?`<button type="button" class="secondary" data-dialog-cancel>${esc(cancelText)}</button>`:''}<button type="button" class="${danger?'danger-button':'primary'}" data-dialog-confirm>${esc(confirmText)}</button></div></div></section>`);const modal=document.getElementById(id);let settled=false;const finish=value=>{if(settled)return;settled=true;modal?.remove();releaseDialog(modal);resolve(value)};const confirmButton=modal.querySelector('[data-dialog-confirm]');const typed=requireText?modal.querySelector('.confirm-dialog-input'):null;const typedMatches=()=>Boolean(typed)&&typed.value.trim()===String(requireText).trim();if(typed){confirmButton.disabled=true;typed.addEventListener('input',()=>{confirmButton.disabled=!typedMatches()});typed.addEventListener('keydown',event=>{if(event.key==='Enter'&&typedMatches()){event.preventDefault();finish(typed.value.trim())}})}confirmButton.onclick=()=>finish(typed?(typedMatches()?typed.value.trim():false):true);modal.querySelector('[data-dialog-cancel]')?.addEventListener('click',()=>finish(false));openDialog(modal,{role:'alertdialog',initialFocus:typed||confirmButton,onDismiss:()=>finish(false)})})}
function confirmAction(message,title='Confirm deletion'){return appDialog({title,message,confirmText:'Delete',danger:true})}
function dependencyNotice(){if(!state.dependencies||state.dependencies.ok)return '';const missing=state.dependencies.engines.map(item=>`${item.engine}: ${item.client.available?'client ready':'client missing'}, ${item.dump.available?'dump ready':'dump missing'}`).join(' · ');return `<div class="callout dependency-warning"><b>Bundled backup tools required</b><br>${esc(missing)}<br>Connection tests and database discovery are ready; use Settings → Database tools to install or repair the dump tools for backups and restores.</div>`}
function renderDependencyBanner(){const el=$('#dependency-banner');if(!el)return;el.innerHTML=dependencyNotice();if(state.dependencies&&!state.dependencies.ok&&state.role==='admin'){const action=document.createElement('button');action.type='button';action.className='secondary dependency-setup-button';action.textContent='Set up database tools';action.onclick=()=>void openDependencySetup();el.firstElementChild?.appendChild(action)}el.classList.toggle('hidden',!state.dependencies||state.dependencies.ok)}
function renderEncryptionBanner(){const el=$('#encryption-banner');if(!el)return;const issue=state.encryption?.status==='error';el.innerHTML=issue?`<div class="callout encryption-warning"><b>Encryption key problem</b><br>${esc(state.encryption.message)}<br><small>Restore the original key, then restart VaultBack. Do not delete the SQLite database.</small></div>`:'';el.classList.toggle('hidden',!issue)}
async function loadHealthDetails(){try{const health=await api('/api/health/details');state.dependencies=health.dependencies||null;state.encryption=health.encryption||null;state.capacity=health.capacity||[]}catch{state.dependencies=null;state.encryption=null;state.capacity=[]}renderDependencyBanner();renderEncryptionBanner();renderSecurityPill()}
// The sidebar pill reports only what the server's encryption-key check proved. No result, or a
// check that has not run yet, is "not checked", never "protected".
function securityPillState(encryption) {
  if (!encryption || typeof encryption !== 'object') return { state: 'unchecked', title: 'Key not checked', detail: 'Encryption check unavailable', label: 'Encryption key not checked: the server check is unavailable' };
  if (encryption.status === 'error') return { state: 'error', title: 'Key problem', detail: 'Secrets cannot be decrypted', label: 'Encryption key problem: stored secrets cannot be decrypted with the configured key' };
  if (encryption.status !== 'ok' || !encryption.checkedAt) return { state: 'unchecked', title: 'Key not checked', detail: 'Check has not run yet', label: 'Encryption key not checked yet' };
  const records = Number(encryption.checkedRecords || 0);
  const detail = records ? `Key verified on ${records} secret${records === 1 ? '' : 's'}` : 'Key ready; no secrets stored yet';
  return { state: 'protected', title: 'Protected workspace', detail, label: `Workspace protected: ${detail.charAt(0).toLowerCase()}${detail.slice(1)}, checked ${fmtDate(encryption.checkedAt)}` };
}
function renderSecurityPill() {
  const pill = $('#security-pill');
  if (!pill) return;
  const view = securityPillState(state.encryption);
  pill.dataset.state = view.state;
  pill.setAttribute('aria-label', view.label);
  pill.dataset.tooltip = view.label;
  const title = $('#security-pill-title');
  const detail = $('#security-pill-detail');
  if (title) title.textContent = view.title;
  if (detail) detail.textContent = view.detail;
}
function ensureUpdatePanel() {
  if ($('#update-panel') || !$('#dependency-tools-panel')) return;
  $('#dependency-tools-panel').insertAdjacentHTML('beforebegin', '<div class="panel update-panel" id="update-panel"><div class="panel-head"><div><span class="kicker">SOFTWARE LIFECYCLE</span><h3>Software updates</h3></div><span id="update-state-badge" class="tag">Not checked</span></div><p class="hint">VaultBack checks a checksum-verified release manifest and downloads release packages over HTTPS. Your database credentials, encryption key, tools, and backup files are never replaced by an application update.</p><div id="update-status" class="update-status" aria-live="polite"><div class="empty">Checking release information...</div></div><div class="form-actions"><button type="button" class="secondary" id="check-for-updates">Check for updates</button><button type="button" class="secondary hidden" id="view-release-notes">View release notes</button><button type="button" class="primary hidden" id="install-update">Install update</button></div><p class="hint">Updates are administrator-controlled and require a working PM2, aaPanel, Docker, or systemd supervisor to start the new process after the graceful restart.</p></div>');
}

function renderUpdatePanel() {
  const panel = $('#update-panel');
  if (!panel) return;
  const info = state.update || {};
  const badge = $('#update-state-badge');
  const status = $('#update-status');
  const notes = $('#view-release-notes');
  const install = $('#install-update');
  if (badge) {
    badge.textContent = info.updateAvailable ? 'Update available' : info.status === 'failed' ? 'Check failed' : info.status === 'current' ? 'Up to date' : info.status === 'installed' ? 'Updated' : 'Not checked';
    badge.className = `tag ${info.updateAvailable ? 'update-available' : ''}`;
  }
  if (status) {
    const history = Array.isArray(info.releases) ? info.releases : [];
    const historyMarkup = `<div class="update-history"><div class="update-history-head"><div><b>Release changelog</b><span>Changes available after ${esc(info.currentVersion || 'your version')}</span></div><span class="tag">${history.length} newer version${history.length === 1 ? '' : 's'}</span></div>${history.length ? `<div class="update-history-list">${history.map(release => `<article class="update-history-item"><div><b>VaultBack v${esc(release.version)}</b>${release.version === info.latestVersion ? '<span class="tag">Latest</span>' : ''}<small>${esc(release.publishedAt ? fmtDate(release.publishedAt) : 'Release notes')}</small></div><a class="small-button" href="${esc(release.releaseNotesUrl)}" target="_blank" rel="noopener noreferrer">View changelog</a></article>`).join('')}</div>` : '<div class="empty">No releases newer than the installed version were found.</div>'}</div>`;
    const keyNote = info.signingKeyConfigured === false && !info.error ? '<div class="callout dependency-warning">In-app updates are disabled: no update signing public key is configured. Set UPDATE_PUBLIC_KEY (see the README), or update with the release install scripts.</div>' : '';
    status.innerHTML = keyNote + (info.error ? `<div class="callout dependency-warning">${esc(info.error)}</div>` : `<div class="update-summary"><div><span>Current version</span><b>${esc(info.currentVersion || '—')}</b></div><div><span>Latest version</span><b>${esc(info.latestVersion || 'Not checked')}</b></div><div><span>Channel</span><b>${esc(info.channel || 'stable')}</b></div><div><span>Last checked</span><b>${esc(info.checkedAt ? fmtDate(info.checkedAt) : 'Not checked')}</b></div></div>${info.updateAvailable ? `<p class="update-available-note">A newer release is ready. Review the release notes before installing.</p>` : info.status === 'installed' ? '<p class="update-success-note">The application reports that the release was installed successfully.</p>' : ''}${info.checkedAt ? historyMarkup : ''}`);
  }
  if (notes) {
    notes.classList.toggle('hidden', !info.releaseNotesUrl);
    notes.onclick = () => { if (info.releaseNotesUrl) window.open(info.releaseNotesUrl, '_blank', 'noopener,noreferrer'); };
  }
  if (install) {
    if (updateInstallInFlight) {
      install.classList.remove('hidden');
      install.disabled = true;
    } else {
      install.classList.toggle('hidden', !info.updateAvailable);
      install.disabled = !info.updateAvailable;
    }
  }
  renderUpdateIndicator();
}

async function loadUpdateInfo(check = false) {
  if (state.role !== 'admin' || updateCheckInFlight) return;
  updateCheckInFlight = true;
  ensureUpdatePanel();
  try {
    state.update = await api(check ? '/api/settings/update/check' : '/api/settings/update', check ? { method: 'POST', body: JSON.stringify({}) } : {});
    renderUpdatePanel();
  } catch (e) {
    state.update = { status: 'failed', error: e.message };
    renderUpdatePanel();
  } finally {
    updateCheckInFlight = false;
  }
}
function setBusyButtonLabel(button, label) {
  if (!button || button.dataset.busy !== 'true') return;
  button.innerHTML = `<span class="button-spinner" aria-hidden="true"></span><span>${esc(label)}</span>`;
}
// Polls the public liveness endpoint until accept(health, sawOutage) returns true. sawOutage turns
// true once a probe failed, which is how a restart without a version change is recognised.
async function pollServerHealth(accept, timeoutMs, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let lastVersion = '';
  let sawOutage = false;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`/api/health?update=${encodeURIComponent(String(Date.now()))}`, { cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' } });
      if (response.ok) {
        const health = await response.json();
        lastVersion = String(health?.version || '');
        if (accept(health, sawOutage)) return { health, lastVersion, sawOutage };
      } else sawOutage = true;
    } catch { sawOutage = true; }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  return { health: null, lastVersion, sawOutage };
}
async function waitForUpdatedServer(targetVersion, timeoutMs = 180000) {
  const result = await pollServerHealth(health => String(health?.version || '') === String(targetVersion), timeoutMs);
  if (result.health) return result.health;
  throw new Error(result.lastVersion ? `VaultBack is reachable but still reports version ${result.lastVersion}.` : 'VaultBack did not become reachable after the update.');
}
// A restart is confirmed only after the server was seen going away and answering again.
async function waitForRestartedServer(timeoutMs = 120000) {
  const result = await pollServerHealth((health, sawOutage) => sawOutage, timeoutMs, 750);
  if (result.health) return result.health;
  throw new Error(result.sawOutage
    ? `VaultBack has not come back after ${Math.round(timeoutMs / 1000)} seconds. Check the process manager (PM2, aaPanel, Docker or systemd), then reload this page.`
    : `VaultBack did not stop within ${Math.round(timeoutMs / 1000)} seconds, so the restart was not confirmed. Check the server log.`);
}
async function startUpdate() {
  const button = $('#install-update');
  if (!button || updateInstallInFlight) return;
  const confirmed = await appDialog({ title: 'Install VaultBack update?', message: 'VaultBack will download and verify the release, preserve data and credentials, then restart through the configured process manager. Do not start a backup during the update.', confirmText: 'Install update', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  updateInstallInFlight = true;
  setButtonBusy(button, true, 'Installing update…');
  renderUpdatePanel();
  try {
    const result = await api('/api/settings/update/install', { method: 'POST', body: JSON.stringify({}) });
    if (!result) throw new Error('The update did not start.');
    const targetVersion = String(result.targetVersion || state.update?.latestVersion || '');
    if (!targetVersion) throw new Error('The update did not provide a target version.');
    state.update = { ...(state.update || {}), status: 'installing', updateAvailable: false, latestVersion: targetVersion };
    setBusyButtonLabel(button, 'Waiting for server restart…');
    toast('Update started. Waiting for the new server to become healthy…');
    await waitForUpdatedServer(targetVersion);
    setBusyButtonLabel(button, 'Restart successful. Reloading…');
    await new Promise(resolve => setTimeout(resolve, 350));
    window.location.reload();
  } catch (e) {
    updateInstallInFlight = false;
    state.update = { ...(state.update || {}), status: 'failed', updateAvailable: Boolean(state.update?.latestVersion), error: e.message || 'Update failed' };
    setButtonBusy(button, false);
    renderUpdatePanel();
    toast(e.message || 'Update failed', true);
  }
}
function closeDependencySetup(){const modal=$('#dependency-setup-modal');modal?.remove();releaseDialog(modal)}
function dependencyInstallMarkup(job){const percent=Number.isFinite(Number(job?.percent))?Math.max(0,Math.min(100,Number(job.percent))):0;const complete=job?.state==='completed';const failed=job?.state==='failed';return `<div class="dependency-install-status ${complete?'is-complete':''} ${failed?'is-failed':''}"><div class="dependency-install-status-head"><b>${esc(job?.message||'Preparing tool setup…')}</b><span>${complete?'Ready':failed?'Failed':`${percent}%`}</span></div><div class="dependency-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}"><span style="width:${percent}%"></span></div>${job?.totalBytes?`<small>${esc(fmtBytes(job.bytesDownloaded))} of ${esc(fmtBytes(job.totalBytes))}</small>`:''}${failed?`<div class="callout dependency-warning">${esc(job.error||job.message||'Tool setup failed')}</div>`:''}</div>`}
function toolStatusLabel(status){return status==='working'?'Working fine':status==='missing'?'Missing':'Corrupt or not responding'}
function toolStatusDescription(item){const client=item.client?.status||'missing';const dump=item.dump?.status||'missing';return `Client: ${item.client?.command||'not found'} · ${toolStatusLabel(client)}; dump: ${item.dump?.command||'not found'} · ${toolStatusLabel(dump)}`}
function renderDependencyDiagnostics(data){
  const root=$('#dependency-tools-status');
  const repair=$('#repair-dependency-tools');
  if(!root)return;
  if(!data?.engines?.length){root.innerHTML='<div class="empty">Unable to check database tools.</div>';if(repair)repair.classList.add('hidden');return}
  root.innerHTML=`<div class="tool-status-list">${data.engines.map(item=>{const status=['working','missing','corrupt'].includes(item.status)?item.status:'corrupt';const label=item.engine==='mysql'?'MySQL':'MariaDB';return `<div class="tool-status-row"><div class="tool-status-copy"><b>${esc(label)} tools</b><small>${esc(toolStatusDescription(item))}</small></div><span class="tool-status-badge ${status}">${esc(toolStatusLabel(status))}</span></div>`}).join('')}</div>`;
  if(repair){repair.classList.toggle('hidden',state.role!=='admin'||!data.installer?.supported);repair.disabled=false}
}
async function loadDependencyDiagnostics(force=false){
  const root=$('#dependency-tools-status');
  if(!force&&state.toolDiagnostics&&Date.now()-state.toolDiagnosticsLoadedAt<30000){renderDependencyDiagnostics(state.toolDiagnostics);return}
  if(state.toolDiagnosticsLoading)return;
  state.toolDiagnosticsLoading=true;
  if(root)root.innerHTML='<div class="empty">Checking database tools…</div>';
  try{state.toolDiagnostics=await api('/api/dependencies/status');state.toolDiagnosticsLoadedAt=Date.now();renderDependencyDiagnostics(state.toolDiagnostics)}catch(e){if(root)root.innerHTML=`<div class="callout dependency-warning">${esc(e.message||'Unable to check database tools.')}</div>`}finally{state.toolDiagnosticsLoading=false}
}
async function repairDependencyTools(){
  if(state.role!=='admin')return toast('Only an administrator can repair database tools',true);
  const confirmed=await appDialog({title:'Repair database tools?',message:'VaultBack will remove its platform-specific portable tool directory, then download and verify a fresh official package inside this application directory. Operating-system installations and PATH entries are ignored.',confirmText:'Repair and redownload',cancelText:'Cancel',danger:true});
  if(!confirmed)return;
  const button=$('#repair-dependency-tools');
  const root=$('#dependency-tools-status');
  try{await withButtonBusy(button, async()=>{let job=await api('/api/dependencies/repair',{method:'POST',body:JSON.stringify({})});if(root)root.innerHTML=dependencyInstallMarkup(job);while(!['completed','failed'].includes(job.state)){await new Promise(resolve=>setTimeout(resolve,900));job=await api(`/api/dependencies/install/${encodeURIComponent(job.id)}`);if(root)root.innerHTML=dependencyInstallMarkup(job)}if(job.state==='completed'){state.toolDiagnostics=null;state.toolDiagnosticsLoadedAt=0;await loadHealthDetails();await loadDependencyDiagnostics(true);toast('Database tools repaired and ready')}else{await loadDependencyDiagnostics(true);toast(job.error||'Tool repair failed',true)}},'Repairing tools…')}catch(e){if(root)root.innerHTML=`<div class="callout dependency-warning">${esc(e.message||'Tool repair failed')}</div>`;toast(e.message||'Tool repair failed',true)}
}
function bindDependencyToolsControls(){if(document.body.dataset.dependencyToolsBound)return;document.body.dataset.dependencyToolsBound='1';$('#refresh-dependency-tools')?.addEventListener('click',()=>void withButtonBusy($('#refresh-dependency-tools'),()=>loadDependencyDiagnostics(true),'Refreshing…'));$('#repair-dependency-tools')?.addEventListener('click',()=>void repairDependencyTools())}
async function openDependencySetup(){if(state.role!=='admin')return toast('Only an administrator can install database tools',true);if($('#dependency-setup-modal'))return;let installer;try{installer=await api('/api/dependencies')}catch(e){return toast(e.message,true)}const pkg=installer.installer?.packages?.[0];const root=$('#modal-root');if(!root)return;if(!installer.installer?.supported||!pkg){root.insertAdjacentHTML('beforeend',`<section id="dependency-setup-modal" class="dependency-setup-modal" role="dialog" aria-modal="true" aria-labelledby="dependency-setup-title"><div class="dependency-setup-card"><button type="button" class="modal-close" aria-label="Close tool setup" data-action="closeDependencySetup">×</button><span class="kicker">FIRST-TIME SETUP</span><h2 id="dependency-setup-title">Database tools</h2><p>Automatic downloads are not available for this server platform. Use the manual portable-tool instructions in the setup guide.</p><div class="callout dependency-warning">Supported automatic packages currently cover Windows x64 and Linux x64. Existing system tools and configured binary paths remain supported.</div><div class="form-actions"><button type="button" class="secondary" data-action="closeDependencySetup">Close</button></div></div></section>`);openDialog($('#dependency-setup-modal'),{onDismiss:closeDependencySetup});return}root.insertAdjacentHTML('beforeend',`<section id="dependency-setup-modal" class="dependency-setup-modal" role="dialog" aria-modal="true" aria-labelledby="dependency-setup-title"><div class="dependency-setup-card"><button type="button" class="modal-close" aria-label="Close tool setup" data-action="closeDependencySetup">×</button><span class="kicker">FIRST-TIME SETUP</span><h2 id="dependency-setup-title">Prepare database tools</h2><p>VaultBack can download the official MariaDB community client pack and use its compatible client and dump tools for both MySQL and MariaDB connections.</p><div class="dependency-package-card"><div><b>MariaDB ${esc(pkg.version)} portable client pack</b><small>Official source: ${esc(pkg.source||'MariaDB archive')}</small></div><span class="tag">Verified download</span></div><div class="callout">Only the command-line client tools are installed. No database server is installed, and your credentials are not sent to MariaDB.</div><div id="dependency-install-status" aria-live="polite"><div class="dependency-install-status"><div class="dependency-install-status-head"><b>Ready to download</b><span>Not started</span></div></div></div><div class="form-actions"><button type="button" class="secondary" data-action="closeDependencySetup">Close</button><button type="button" class="primary" id="start-dependency-install">Download and install</button></div></div></section>`);openDialog($('#dependency-setup-modal'),{onDismiss:closeDependencySetup});const start=$('#start-dependency-install');const status=$('#dependency-install-status');start.onclick=async()=>{start.disabled=true;try{let job=await api('/api/dependencies/install',{method:'POST',body:JSON.stringify({})});status.innerHTML=dependencyInstallMarkup(job);while(!['completed','failed'].includes(job.state)){await new Promise(resolve=>setTimeout(resolve,900));job=await api(`/api/dependencies/install/${encodeURIComponent(job.id)}`);status.innerHTML=dependencyInstallMarkup(job)}if(job.state==='completed'){await loadHealthDetails();toast('Database tools are ready')}else start.disabled=false}catch(e){status.innerHTML=`<div class="callout dependency-warning">${esc(e.message)}</div>`;start.disabled=false}}}
function storageDescription(s){const c=s.config||{};return s.type==='local'?c.path||'Local path':s.type==='ftp'?`${c.host||'FTP host'} · ${c.remotePath||'/'}`:s.type==='webdav'?c.url||'WebDAV URL':s.type==='google-drive'?'Google Drive folder':s.type==='s3'?`S3 · ${c.bucket||'bucket'}${c.objectLockRequired?' · Object Lock':''}`:`OneDrive · ${c.remotePath||'root'}`}
function field(label,name,value='',type='text',extra=''){return `<div class="field"><label for="field-${esc(name)}">${label}</label><input id="field-${esc(name)}" name="${name}" type="${type}" value="${esc(value)}" ${extra}/></div>`}
function authPasswordField(extra='') { return `<div class="field password-field"><label for="auth-password">Password</label><div class="password-input-wrap"><input id="auth-password" name="password" type="password" ${extra}/><button type="button" class="password-toggle" id="auth-password-toggle" aria-label="Show password" aria-pressed="false" title="Show password"><span aria-hidden="true">&#128065;</span></button></div></div>`; }
function initializeAuthPasswordToggle() {
  const input = $('#auth-password');
  const toggle = $('#auth-password-toggle');
  if (!input || !toggle) return;
  toggle.onclick = () => {
    const visible = input.type === 'password';
    input.type = visible ? 'text' : 'password';
    const label = visible ? 'Hide password' : 'Show password';
    toggle.setAttribute('aria-label', label);
    toggle.setAttribute('aria-pressed', String(visible));
    toggle.title = label;
  };
}
function selectField(label,name,options,value=''){return `<div class="field"><label for="field-${esc(name)}">${label}</label><select id="field-${esc(name)}" name="${name}">${options.map(o=>`<option value="${esc(o[0])}" ${o[0]===value?'selected':''}>${esc(o[1])}</option>`).join('')}</select></div>`}
const REFERENCE_LABELS={schedules:['schedule','schedules'],archivedSchedules:['archived schedule','archived schedules'],runs:['backup run','backup runs'],activeExecutions:['queued or running execution','queued or running executions'],activePairs:['queued or running pair','queued or running pairs'],recoveryPlans:['recovery plan','recovery plans'],pitrSources:['enabled PITR source','enabled PITR sources'],pitrBaselines:['PITR baseline setting','PITR baseline settings'],pitrArtifacts:['PITR binlog artifact','PITR binlog artifacts'],executions:['finished execution','finished executions']};
function referenceSummary(values={}){return Object.entries(values||{}).filter(([,count])=>Number(count)>0).map(([key,count])=>`${Number(count)} ${(REFERENCE_LABELS[key]||[key,key])[Number(count)===1?0:1]}`).join(', ')}
// Delegated handlers for controls rendered from HTML strings. The Content-Security-Policy blocks inline
// on* attributes, so markup names its action with data-action (arguments in data-arg and data-arg2).
const UI_ACTIONS = {
  openProcessModal: () => openProcessModal(),
  setView: el => setView(el.dataset.arg),
  closeSetupWizard: () => closeSetupWizard(),
  closeSetupWizardAndView: el => { closeSetupWizard(); setView(el.dataset.arg); },
  closeDependencySetup: () => closeDependencySetup(),
  dismissDialog: el => void requestDialogClose(el.closest('[aria-modal="true"]'), 'cancel'),
  closeRecoveryModal: () => closeRecoveryModal(),
  closeRecoveryModalAndView: el => { closeRecoveryModal(); setView(el.dataset.arg); },
  closeRestoreModal: () => closeRestoreModal(),
  closePitrRehearsalModal: () => closePitrRehearsalModal(),
  editConnection: el => editConnection(el.dataset.arg),
  deleteConnection: el => deleteConnection(el.dataset.arg, el),
  editStorage: el => editStorage(el.dataset.arg),
  deleteStorage: el => deleteStorage(el.dataset.arg, el),
  testStorage: el => testStorage(el, el.dataset.arg),
  checkStorageHealth: el => checkStorageHealth(el, el.dataset.arg),
  editJob: el => editJob(el.dataset.arg),
  deleteJob: el => deleteJob(el.dataset.arg, el),
  runJob: el => runJob(el, el.dataset.arg),
  viewJobRuns: el => viewJobRuns(el.dataset.arg),
  retryRun: el => retryRun(el, el.dataset.arg),
  openRestoreModal: el => openRestoreModal(el.dataset.arg),
  showVerificationReport: el => showVerificationReport(el.dataset.arg),
  downloadRunArtifact: el => downloadRunArtifact(el, el.dataset.arg),
  openPitrCaptureModal: el => openPitrCaptureModal(el.dataset.arg, el.dataset.arg2),
  openPitrConfigurationModal: el => openPitrConfigurationModal(el.dataset.arg),
  openPitrRehearsalModal: el => openPitrRehearsalModal(el.dataset.arg),
  runRecoveryTest: el => runRecoveryTest(el.dataset.arg, el),
  deleteRecoveryPlan: el => deleteRecoveryPlan(el.dataset.arg),
  revokeFleetServer: el => revokeFleetServer(el.dataset.arg),
  openRecoveryConnectionModal: el => openRecoveryConnectionModal(el.dataset.arg),
  deleteRecoveryConnection: el => deleteRecoveryConnection(el.dataset.arg),
  changeAuditPage: el => changeAuditPage(Number(el.dataset.arg)),
  editUser: el => editUser(el.dataset.arg),
  deleteUser: el => deleteUser(el.dataset.arg, el),
  unlockUser: el => unlockUser(el.dataset.arg, el),
  forceLogoutUser: el => forceLogoutUser(el.dataset.arg, el),
  forceLogoutEveryone: () => forceLogoutEveryone()
};
document.addEventListener('click', event => {
  const el = event.target?.closest?.('[data-action]');
  const action = el && !el.disabled && Object.prototype.hasOwnProperty.call(UI_ACTIONS, el.dataset.action) ? UI_ACTIONS[el.dataset.action] : null;
  if (action) action(el, event);
});
document.addEventListener('submit', event => { if (event.target?.matches?.('form[data-no-submit]')) event.preventDefault(); });
// End of delegated UI actions.
const DELETE_TARGETS={job:{path:'jobs',handler:'deleteJob',noun:'schedule',title:'Delete schedule'},connection:{path:'connections',handler:'deleteConnection',noun:'database connection',title:'Delete database connection'},storage:{path:'storage',handler:'deleteStorage',noun:'storage target',title:'Delete storage target'}};
// Shows what still references the item: blocking references stop the delete; run history can only be kept by archiving after the typed name.
async function deleteWithReferences(kind,id,button=null){const target=DELETE_TARGETS[kind];const url=`/api/${target.path}/${encodeURIComponent(id)}`;let refs;try{refs=await api(`${url}/references`)}catch(e){toast(e.message,true);return}const blocking=referenceSummary(refs.blocking);if(blocking){await appDialog({title:`Cannot delete this ${target.noun}`,message:`"${refs.name}" is still used by ${blocking}. Remove or change those first.`,confirmText:'Close',showCancel:false});return}const history=referenceSummary(refs.history);let body;if(history){const typed=await appDialog({title:`Archive this ${target.noun}?`,message:`"${refs.name}" has ${history}. It cannot be deleted while history references it. Archiving hides it and stops new use; recorded runs stay listed and downloadable, and no backup files are removed.`,confirmText:'Archive',danger:true,requireText:refs.name});if(!typed)return;body=JSON.stringify({mode:'archive',confirmName:typed})}else if(!await confirmAction(`Delete the ${target.noun} "${refs.name}"? Nothing references it.`,target.title))return;try{await withButtonBusy(button,async()=>{const result=await api(url,body?{method:'DELETE',body}:{method:'DELETE'});await loadAll();toast(result.archived?`Archived ${refs.name}`:`Deleted ${refs.name}`)},history?'Archiving…':'Deleting…')}catch(e){toast(e.message,true)}}
async function deleteConnection(id,button){return deleteWithReferences('connection',id,button)}
async function deleteStorage(id,button){return deleteWithReferences('storage',id,button)}
async function deleteJob(id,button){return deleteWithReferences('job',id,button)}
async function testStorage(buttonOrId,id){const targetId=id||buttonOrId;const button=id?buttonOrId:null;try{await withButtonBusy(button,async()=>{const r=await api(`/api/storage/${targetId}/test`,{method:'POST'});toast(r.message)},'Testing storage…')}catch(e){toast(e.message,true)}}
async function checkStorageHealth(buttonOrId,id){const targetId=id||buttonOrId;const button=id?buttonOrId:null;try{await withButtonBusy(button,async()=>{const result=await api(`/api/storage/${targetId}/health`,{method:'POST'});state.storageHealth=await api('/api/storage/health');renderStorage();toast(result.message)},'Checking health…')}catch(e){toast(e.message,true)}}
// Bodyless POST endpoints must not receive an empty JSON body declaration.
async function api(url, options={}){const headers={...(options.headers||{})};if(options.body!==undefined)headers['Content-Type']='application/json';const opts={...options,headers};if(opts.method&&opts.method!=='GET'&&state.csrf&&!/\/api\/auth\/(?:login|setup)$/.test(url))opts.headers['x-csrf-token']=state.csrf;const r=await fetch(url,opts);let data={};try{data=await r.json()}catch{}if(!r.ok)throw new Error(data.message||'Request failed');return data}

function applyLiveExecutionSnapshot(payload) {
  if (!payload || !Array.isArray(payload.items) || executionUi.page !== 1 || executionUi.status) return;
  executionUi.listRequest++;
  executionUi.listQuery = new URLSearchParams({ page: 1, pageSize: 15, status: '' }).toString();
  executionUi.items = payload.items;
  executionUi.pageCount = Math.max(1, Number(payload.pageCount) || 1);
  executionUi.error = '';
  executionUi.loaded = true;
  document.getElementById('execution-list')?.removeAttribute('aria-busy');
  renderExecutions();
}

function getLiveOrchestrator() {
  if (liveOrchestrator || !window.VaultBackLive?.createLiveOrchestrator) return liveOrchestrator;
  liveOrchestrator = window.VaultBackLive.createLiveOrchestrator({
    getView: () => state.currentView,
    getRole: () => state.role,
    getSettingsSection: () => new URLSearchParams(window.location.search).get('section') || 'general',
    getHistoryQuery: () => ({ page: executionUi.page, status: executionUi.status }),
    hasSelectedExecution: () => Boolean(executionUi.selectedId),
    applyExecutionSnapshot: applyLiveExecutionSnapshot,
    refreshHistory: () => loadExecutions(),
    refreshActive: () => loadActiveExecutions(),
    refreshDetail: () => refreshExecutionDetail(),
    storeNotificationDeliveries: payload => { state.notificationDeliveries = payload; },
    renderNotificationDeliveries: payload => renderNotificationDeliveries(payload)
  });
  return liveOrchestrator;
}

function closeRealtime() {
  if (!realtimeSource) return;
  realtimeSource.close();
  realtimeSource = null;
}

function realtimeJson(event) {
  try { return JSON.parse(event.data || '{}'); } catch { return null; }
}

// Live-update indicator state. EventSource retries on its own; while it does, the indicators say
// "Reconnecting…", and after LIVE_STALE_AFTER_MS (or when the browser gives up) "Stale since <time>".
const LIVE_STALE_AFTER_MS = 30000;
let liveStaleTimer = null;
function setLiveConnection(status) {
  const previous = state.liveConnection || { status: 'connecting', since: null };
  // Repeated retry errors must not restart the stale countdown or hide an earlier "stale".
  if (status === 'reconnecting' && (previous.status === 'reconnecting' || previous.status === 'stale')) return;
  clearTimeout(liveStaleTimer);
  liveStaleTimer = null;
  const since = status === 'live' || status === 'connecting' ? null : (previous.since || Date.now());
  state.liveConnection = { status, since };
  if (status === 'reconnecting') liveStaleTimer = setTimeout(() => setLiveConnection('stale'), LIVE_STALE_AFTER_MS);
  renderLiveStatus();
}
function renderLiveStatus() {
  const describe = window.VaultBackLive?.liveConnectionStatus;
  if (!describe) return;
  const active = (state.processes || []).filter(item => item.status === 'running').length;
  const view = describe(state.liveConnection, active, value => new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  const markup = `<span class="live-dot" aria-hidden="true"></span> ${esc(view.text)}`;
  for (const selector of ['#process-live-status', '#process-modal-status']) {
    const el = $(selector);
    if (!el) continue;
    el.dataset.state = view.state;
    el.innerHTML = markup;
  }
  const chip = $('#live-connection-chip');
  const chipText = $('#live-connection-text');
  if (chip) chip.dataset.state = view.state;
  // The header chip omits the active count and changes only with the connection state, so its
  // status role announces connection changes rather than every process tick.
  const headerText = view.state === 'live' ? 'Live updates' : view.text;
  if (chipText && chipText.textContent !== headerText) chipText.textContent = headerText;
}

function connectRealtime() {
  if (!state.csrf || !window.EventSource) return;
  closeRealtime();
  const topics = 'processes,backup_runs,sessions,rate_limit,updates,storage_health,downloads,recovery_tests,pitr_rehearsals,executions,protection' + (state.role==='admin'?',notification_deliveries':'');
  const sessionsOptions = state.list.sessions || { page: 1, pageSize: 25 };
  const usageOptions = state.list.apiUsage || { page: 1, pageSize: 25 };
  const query = new URLSearchParams({ topics, sessionPage: String(sessionsOptions.page || 1), sessionPageSize: String(sessionsOptions.pageSize || 25), ratePage: String(usageOptions.page || 1), ratePageSize: String(usageOptions.pageSize || 25) });
  const source = new EventSource(`/api/events?${query}`, { withCredentials: true });
  realtimeSource = source;
  source.addEventListener('connected', () => { setLiveConnection('live'); getLiveOrchestrator()?.onConnected(); });
  source.addEventListener('executions', event => getLiveOrchestrator()?.onExecutions(realtimeJson(event)));
  source.addEventListener('protection',event=>{const payload=realtimeJson(event);if(Array.isArray(payload)){executionUi.protection=payload;renderProtection();}});
  source.addEventListener('notification_deliveries',event=>getLiveOrchestrator()?.onNotificationDeliveries(realtimeJson(event)));
  source.addEventListener('error', () => { state.operationsProcessesAt = null; renderOverviewOperations(); });
  source.addEventListener('processes', event => {
    const payload = realtimeJson(event);
    if (!payload || !Array.isArray(payload.items)) return;
    state.processes = payload.items;
    state.operationsProcessesAt = Date.now();
    renderProcesses();
    renderProcessIndicator();
    renderOverviewOperations();
    renderLiveStatus();
  });
  source.addEventListener('sessions', event => {
    const payload = realtimeJson(event);
    if (!payload || state.role !== 'admin') return;
    state.sessionInfo = payload;
    state.sessions = payload.items || [];
    if (state.currentView === 'sessions') renderSessionsWithUsage();
  });
  source.addEventListener('rate_limit', event => {
    const payload = realtimeJson(event);
    if (!payload || state.role !== 'admin') return;
    state.apiUsage = payload;
    if (state.currentView === 'sessions') renderSessionsWithUsage();
  });
  source.addEventListener('updates', event => {
    const payload = realtimeJson(event);
    if (!payload || state.role !== 'admin') return;
    state.update = payload;
    renderUpdatePanel();
    renderUpdateIndicator();
  });
  source.addEventListener('storage_health', event => {
    const payload = realtimeJson(event);
    if (!Array.isArray(payload)) return;
    state.storageHealth = payload;
    renderOverviewOperations();
    if (state.currentView === 'storage') renderStorage();
  });
  source.addEventListener('backup_runs', () => {
    const refreshes = [loadDashboardRuns(), loadBackupActivity()];
    if (['jobs', 'runs'].includes(state.currentView)) refreshes.push(loadCollection('runs'));
    void Promise.all(refreshes).then(() => {
      if (state.currentView === 'runs') renderRuns();
      renderDashboard();
    });
  });
  source.addEventListener('downloads', event => {
    const payload = realtimeJson(event);
    const waiter = payload?.id ? vaultbackDownloadWaiters[payload.id] : null;
    if (waiter) waiter(payload);
  });
  source.addEventListener('recovery_tests', event => {
    const payload = realtimeJson(event);
    if (!payload || state.role !== 'admin') return;
    state.recovery = payload;
    if (state.currentView === 'recovery') renderRecovery();
  });
  source.addEventListener('pitr_rehearsals', event => {
    const payload = realtimeJson(event);
    if (!Array.isArray(payload) || state.role !== 'admin' || !state.recovery?.pitr) return;
    state.recovery.pitr.rehearsals = payload;
    if (state.currentView === 'recovery') renderRecovery();
  });
  source.onerror = () => {
    // EventSource performs its own bounded reconnect loop. Do not show a toast
    // for transient proxy/network interruptions or create fallback polling; the
    // live indicators say "Reconnecting…" or "Stale since" instead.
    if (realtimeSource !== source) return;
    setLiveConnection(source.readyState === 2 ? 'stale' : 'reconnecting');
  };
}

async function downloadRunArtifact(button, id) {
  if (!button || button.disabled) return;
  if (state.role === 'viewer') return toast('Only operators and administrators can download backups', true);
  const original = button.innerHTML || 'Download';
  button.disabled = true;
  const showDownloadProgress = (status, label = 'Preparing') => {
    const percent = Math.max(0, Math.min(100, Number(status?.percent || 0)));
    button.innerHTML = `<span class="button-spinner" aria-hidden="true"></span><span>${esc(label)} · ${percent}%</span>`;
    button.setAttribute('aria-label', `${label} ${percent}%`);
  };
  const waitForDownloadPreparation = status => new Promise((resolve, reject) => {
    let finished = false;
    let fallbackTimer;
    const finish = (error, value) => { if (finished) return; finished = true; clearInterval(fallbackTimer); delete vaultbackDownloadWaiters[status.id]; error ? reject(error) : resolve(value); };
    const handle = next => { showDownloadProgress(next); if (next.state === 'ready') finish(null, next); else if (next.state === 'failed') finish(new Error(next.error || next.message || 'Backup download preparation failed')); };
    vaultbackDownloadWaiters[status.id] = handle;
    fallbackTimer = setInterval(async () => { try { handle(await api(`/api/downloads/${encodeURIComponent(status.id)}/status`)); } catch (error) { finish(error); } }, 2000);
    handle(status);
  });
  try {
    let preparation = await api(`/api/runs/${encodeURIComponent(id)}/download/prepare`, { method: 'POST', body: JSON.stringify({}) });
    if (preparation.state !== 'ready') preparation = await waitForDownloadPreparation(preparation);
    showDownloadProgress(preparation, 'Starting');
    const response = await fetch(`/api/downloads/${encodeURIComponent(preparation.id)}/file`, { credentials: 'same-origin' });
    if (!response.ok) {
      let message = 'Backup download failed';
      try { const data = await response.json(); message = data.message || message; } catch {}
      throw new Error(message);
    }
    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = (response.headers.get('content-disposition')?.match(/filename="?([^";]+)"?/i)?.[1] || `vaultback-backup-${id}.bin`).replace(/[\\/\0]/g, '_');
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    if (response.headers.get('x-vaultback-verification') === 'unverified') {
      const check = response.headers.get('x-vaultback-archive-check');
      toast(`Downloaded, but Unverified: the SHA-256 matched, ${check === 'header-readable' ? 'but no end-of-dump marker was found at backup time, so the dump may be incomplete' : 'but no passing archive check was recorded at backup time'}.`, true);
    }
  } catch (error) {
    toast(error.message || 'Backup download failed', true);
  } finally {
    button.disabled = false;
    button.innerHTML = original;
    button.removeAttribute('aria-label');
  }
}

document.addEventListener('click', event => {
  const link = event.target instanceof Element ? event.target.closest('a[href*="/api/runs/"][href$="/download"]') : null;
  if (!link) return;
  const match = link.getAttribute('href')?.match(/\/api\/runs\/([^/]+)\/download$/);
  if (!match) return;
  event.preventDefault();
  void downloadRunArtifact(link, decodeURIComponent(match[1]));
});

// Corrected form implementations: the original forms rendered a div and then
// passed it to FormData, which only accepts an HTMLFormElement.



function renderJobDatabaseScope(el, groups, selections, scope){const host=el.querySelector('#job-database-scope');const chosen=new Map((selections||[]).map(item=>[String(item.connectionId),new Set(item.databases||[])]));host.innerHTML=`<label for="job-database-scope-select">Backup scope</label><select id="job-database-scope-select" name="databaseScope"><option value="selected" ${scope==='selected'?'selected':''}>Selected databases</option><option value="all" ${scope==='all'?'selected':''}>All databases from selected connections</option></select><div id="job-database-checklist" class="database-checklist-host"></div>`;const draw=()=>{host.querySelectorAll('input[name="databases"]').forEach(input=>{const set=chosen.get(input.dataset.connectionId)||new Set();if(input.checked)set.add(input.value);else set.delete(input.value);chosen.set(input.dataset.connectionId,set)});const all=host.querySelector('[name=databaseScope]').value==='all';const search=String(host.querySelector('[name=databaseSearch]')?.value||'').trim().toLowerCase();const filtered=groups.map(group=>({...group,databases:group.databases.filter(name=>!search||`${group.name} ${name}`.toLowerCase().includes(search))})).filter(group=>group.databases.length);const checklist=all?'<div class="callout">Every database visible to each selected connection will be backed up.</div>':groups.length?`<input class="database-search" name="databaseSearch" type="search" placeholder="Search connection or database" value="${esc(search)}" autocomplete="off" /><div class="database-checklist grouped-database-checklist">${filtered.length?filtered.map(group=>`<fieldset class="database-group"><legend>${esc(group.name)} <small>${group.databases.length}</small></legend>${group.databases.map(name=>`<label class="database-check-item"><input type="checkbox" name="databases" data-connection-id="${esc(group.connectionId)}" value="${esc(name)}" ${chosen.get(group.connectionId)?.has(name)?'checked':''}> <span>${esc(name)}</span></label>`).join('')}</fieldset>`).join(''):'<div class="empty">No databases match this search.</div>'}</div>`:'<div class="callout">Select at least one database connection first.</div>';host.querySelector('#job-database-checklist').innerHTML=checklist;host.querySelector('[name=databaseSearch]')?.addEventListener('input',draw)};host.querySelector('[name=databaseScope]').onchange=draw;draw()}
function renderJobObjectOptions(el, layout, selected = {}) { const host = el.querySelector('#job-object-options'); if (!host) return; const tableLayout = layout === 'table'; const values = { views: tableLayout ? false : true, routines: tableLayout ? false : true, triggers: true, events: tableLayout ? false : true, ...selected }; host.setAttribute('role', 'group'); host.setAttribute('aria-labelledby', 'job-object-options-label'); host.innerHTML = `<span class="field-label" id="job-object-options-label">Database objects</span><div class="backup-object-options"><label class="backup-object-option"><input type="checkbox" name="backupObjectViews" ${values.views ? 'checked' : ''} ${tableLayout ? '' : 'disabled'}><span><b>Views</b><small>${tableLayout ? 'Add view definitions to a separate database objects file.' : 'Included automatically in this layout.'}</small></span></label><label class="backup-object-option"><input type="checkbox" name="backupObjectRoutines" ${values.routines ? 'checked' : ''} ${tableLayout ? '' : 'disabled'}><span><b>Stored procedures and functions</b><small>${tableLayout ? 'Add routines to the database objects file.' : 'Included automatically in this layout.'}</small></span></label><label class="backup-object-option"><input type="checkbox" name="backupObjectTriggers" ${values.triggers ? 'checked' : ''} ${tableLayout ? '' : 'disabled'}><span><b>Triggers</b><small>${tableLayout ? 'Include triggers with each table SQL file.' : 'Included automatically in this layout.'}</small></span></label><label class="backup-object-option"><input type="checkbox" name="backupObjectEvents" ${values.events ? 'checked' : ''} ${tableLayout ? '' : 'disabled'}><span><b>Scheduled events</b><small>${tableLayout ? 'Add event definitions to the database objects file.' : 'Included automatically in this layout.'}</small></span></label></div><div class="callout">Indexes are included automatically in each table definition. Single-file and per-database layouts already include database objects through the standard dump.</div>`; }

function showConnectionForm(item={}){const el=$('#connection-form');el.classList.remove('hidden');el.innerHTML=formShell(item.id?'Edit database':'Add database',field('Display name','name',item.name)+selectField('Engine','engine',[['mysql','MySQL'],['mariadb','MariaDB']],item.engine||'mysql')+field('Host','host',item.host||'127.0.0.1')+field('Port','port',item.port||3306,'number')+field('Username','username',item.username||'')+field('Password','password','','password',item.id?'placeholder="Leave blank to keep current; empty passwords are supported" autocomplete="new-password"':'placeholder="Optional" autocomplete="new-password"')+`<div class="field"><label for="field-ssl">Transport security</label><select id="field-ssl" name="ssl"><option value="false" ${!item.ssl?'selected':''}>Standard connection</option><option value="true" ${item.ssl?'selected':''}>Require SSL/TLS</option></select></div>`);const form=el.querySelector('.form-shell');const friendlyError=(message)=>message==='Internal server error'?'Could not test connection. Check that the MySQL/MariaDB client is installed and the database is reachable.':message;const readData=()=>{const f=new FormData(form);const data=Object.fromEntries(f);return {id:item.id,...data,port:Number(f.get('port')),ssl:f.get('ssl')==='true'}};const testButton=document.createElement('button');testButton.type='button';testButton.className='secondary';testButton.id='test-connection';testButton.textContent='Test connection';el.querySelector('.form-actions').insertBefore(testButton,el.querySelector('#save-form'));testButton.onclick=async()=>{try{await withButtonBusy(testButton,async()=>{const result=await api('/api/connections/test',{method:'POST',body:JSON.stringify(readData())});if(!result.ok)throw new Error(result.message);toast(result.message||'Database connection successful')},'Testing connection…')}catch(e){toast(friendlyError(e.message),true)}};$('#save-form').onclick=async()=>{const save=$('#save-form');try{await withButtonBusy(save,async()=>{const data=readData();const result=await api('/api/connections/test',{method:'POST',body:JSON.stringify(data)});if(!result.ok)throw new Error(result.message);await api('/api/connections',{method:'POST',body:JSON.stringify(data)});toast(`${result.message}; database saved`);closeForms();await loadAll()},'Saving database…')}catch(e){toast(friendlyError(e.message),true)}}}



function showAuth(setup){
  closeRealtime();
  $('#auth-loading')?.classList.add('hidden');
  $('#app-shell')?.classList.add('hidden');
  $('#auth-screen').classList.remove('hidden');
  const content=setup?`<h2>Set up your control plane</h2><p>Create the first administrator. This account is required to manage credentials and backup destinations.</p><div class="callout">Your encryption key is generated and kept with the application data directory. Back up that key together with the SQLite file.</div>${field('Admin username','username','','text','autocomplete="username"')}${authPasswordField('autocomplete="new-password" minlength="12"')}<div id="auth-feedback" class="auth-feedback" role="alert" aria-live="assertive" hidden></div><button class="primary" id="auth-submit" type="submit">Create administrator</button><div class="auth-note">Use at least 12 characters. Keep this admin account private.</div>`:`<h2>Welcome back</h2><p>Sign in to manage backup sources, schedules, and destinations.</p>${field('Username','username','','text','autocomplete="username"')}${authPasswordField('autocomplete="current-password"')}<div id="auth-feedback" class="auth-feedback" role="alert" aria-live="assertive" hidden></div><button class="primary" id="auth-submit" type="submit">Sign in</button>`;
  $('#auth-content').innerHTML=`${dependencyNotice()}<form id="auth-form">${content}</form>`;
  initializeAuthPasswordToggle();
  $('#auth-form').onsubmit=async(event)=>{
    event.preventDefault();
    const form=event.currentTarget;
    const f=new FormData(form);
    const button=$('#auth-submit');
    const feedback=$('#auth-feedback');
    setButtonBusy(button, true, setup ? 'Creating account…' : 'Signing in…');
    feedback?.classList.remove('show');
    try{const result=await api(setup?'/api/auth/setup':'/api/auth/login',{method:'POST',body:JSON.stringify(Object.fromEntries(f))});if(result.mfaRequired){showMfaLoginStep(result);return}await finishSignIn(setup,f.get('username'))}
    catch(e){const message=e.message||'Unable to continue';if(feedback){feedback.textContent=message;feedback.hidden=false;feedback.classList.add('show');feedback.scrollIntoView?.({block:'nearest'})}toast(message,true);setButtonBusy(button, false)}
  };
  $('#auth-form').addEventListener('input',()=>{const feedback=$('#auth-feedback');if(feedback){feedback.hidden=true;feedback.classList.remove('show')}});
}
// Shared end of every sign-in path: load the session, open the app and show the two-factor prompt for admins without it.
async function finishSignIn(setup,usernameFallback){const me=await api('/api/auth/me');state.userId=me.userId||'';state.isPrimary=Boolean(me.isPrimary);state.csrf=me.csrfToken;state.role=me.role||'viewer';await loadHealthDetails();$('#auth-screen').classList.add('hidden');$('#app-shell')?.classList.remove('hidden');$('#user-avatar').textContent=String(me.username||usernameFallback||'A').slice(0,1).toUpperCase();await loadAll();applyMfaPrompt(me);if(setup&&state.dependencies&&!state.dependencies.ok)void openDependencySetup()}

// Second sign-in step for accounts with two-factor authentication. No session exists until this succeeds.
function showMfaLoginStep(challenge){
  $('#auth-content').innerHTML=`<form id="auth-mfa-form"><h2>Two-factor authentication</h2><p>Enter the 6-digit code from your authenticator app. If you lost your device, enter one of your recovery codes instead.</p>${field('Authentication code','code','','text','autocomplete="one-time-code" autocapitalize="off" spellcheck="false" maxlength="32" required')}<div id="auth-feedback" class="auth-feedback" role="alert" aria-live="assertive" hidden></div><button class="primary" id="auth-submit" type="submit">Verify</button><button class="secondary" id="auth-mfa-cancel" type="button">Back to password</button><div class="auth-note">The code step expires after 5 minutes. Wrong codes count towards the account lockout.</div></form>`;
  const form=$('#auth-mfa-form');const input=form.querySelector('input[name="code"]');input?.focus();
  $('#auth-mfa-cancel').onclick=()=>showAuth(false);
  form.addEventListener('input',()=>{const feedback=$('#auth-feedback');if(feedback){feedback.hidden=true;feedback.classList.remove('show')}});
  form.onsubmit=async(event)=>{
    event.preventDefault();
    const button=$('#auth-submit');const feedback=$('#auth-feedback');
    setButtonBusy(button,true,'Verifying…');
    try{await api('/api/auth/login/mfa',{method:'POST',body:JSON.stringify({mfaToken:challenge.mfaToken,code:String(input?.value||'').trim()})});await finishSignIn(false,'')}
    catch(e){const message=e.message||'Unable to continue';if(feedback){feedback.textContent=message;feedback.hidden=false;feedback.classList.add('show')}toast(message,true);setButtonBusy(button,false);if(/expired|password again/i.test(message))setTimeout(()=>showAuth(false),1500);else if(input){input.value='';input.focus()}}
  };
}

function applyMfaPrompt(me){
  state.mfa={enabled:Boolean(me?.mfaEnabled),required:Boolean(me?.mfaRequired),enrolmentRequired:Boolean(me?.mfaEnrolmentRequired)};
  if(typeof window.renderMfaBanner==='function')window.renderMfaBanner(me);
  // Administrator actions are blocked on the server until enrolment; take the admin straight to the Security section.
  if(me?.mfaEnrolmentRequired&&!(state.currentView==='settings'&&new URLSearchParams(window.location.search).get('section')==='security')){window.history.pushState({view:'settings',section:'security'},'','/settings?section=security');setView('settings',{history:false})}
}
window.refreshMfaPrompt=async()=>{try{applyMfaPrompt(await api('/api/auth/me'))}catch{}};

async function boot(){try{const health=await api('/api/health');state.version=String(health.version||'');const versionLabel=$('#app-version');if(versionLabel)versionLabel.textContent=state.version?`Version ${state.version}`:'Version unavailable';const status=await api('/api/auth/status');if(!status.setupComplete){showAuth(true);return}try{const me=await api('/api/auth/me');state.userId=me.userId||'';state.isPrimary=Boolean(me.isPrimary);state.csrf=me.csrfToken;state.role=me.role||'viewer';await loadHealthDetails();$('#user-avatar').textContent=me.username.slice(0,1).toUpperCase();$('#auth-loading')?.classList.add('hidden');$('#app-shell')?.classList.remove('hidden');await loadAll();applyMfaPrompt(me)}catch(e){if(state.encryption?.status==='error'){renderEncryptionBanner();toast(state.encryption.message,true)}else showAuth(false)}}catch(e){const loading=$('#auth-loading');if(loading)loading.innerHTML='<div class="auth-loading-card"><b>VaultBack</b><span>Unable to check the session. Refresh to try again.</span></div>';toast(e.message,true)}}
document.querySelectorAll('.nav-item').forEach(b=>b.onclick=event=>{if(b.tagName==='A'&&(event.ctrlKey||event.metaKey||event.shiftKey||event.altKey))return;if(b.tagName==='A')event.preventDefault();if(b.dataset.externalHref){window.location.assign(b.dataset.externalHref);return}setView(b.dataset.view)});document.querySelectorAll('[data-go]').forEach(b=>b.onclick=()=>setView(b.dataset.go));document.querySelectorAll('[data-view-link]').forEach(b=>b.onclick=()=>setView(b.dataset.viewLink));$('#new-connection').onclick=()=>showConnectionForm();$('#new-storage').onclick=()=>showStorageForm();$('#new-job').onclick=()=>{if(!state.connections.length||!state.storage.length){toast('Add a database and storage target first',true);return}showJobForm()};$('#refresh-runs').onclick=async()=>{await loadCollection('runs')};$('#logout').onclick=async()=>{try{await withButtonBusy($('#logout'),()=>api('/api/auth/logout',{method:'POST'}),'Signing out…');location.reload()}catch(e){toast(e.message,true)}};setTimeout(()=>void boot(),0);

function showStorageForm(item={}){
  const el=$('#storage-form');el.classList.remove('hidden');const c=item.config||{};const type=item.type||'local';
  const common=selectField('Storage type','type',[['local','Local disk'],['ftp','FTP / FTPS'],['webdav','WebDAV / Synology'],['google-drive','Google Drive'],['onedrive','OneDrive'],['s3','S3 / S3-compatible Object Lock']],type);
  el.innerHTML=formShell(item.id?'Edit storage target':'Add storage target',field('Display name','name',item.name)+common+`<div id="storage-guide-wrap" class="field full">${storageGuide(type)}</div>`+`<div id="storage-specific" class="form-grid full"></div>`);
  const draw=()=>{const selected=el.querySelector('[name=type]').value;$('#storage-guide-wrap').innerHTML=storageGuide(selected);$('#storage-specific').innerHTML=storageFields(selected,c);const lock=$('#storage-specific [name=objectLockRequired]');if(lock)lock.onchange=()=>{c.objectLockRequired=lock.checked;draw()}};
  el.querySelector('[name=type]').onchange=draw;draw();
  $('#save-form').onclick=async()=>{const save=$('#save-form');try{await withButtonBusy(save,async()=>{const form=el.querySelector('.form-shell');const f=new FormData(form);const data=Object.fromEntries(f);data.config={};el.querySelectorAll('#storage-specific [name]').forEach(input=>{data.config[input.name]=input.type==='checkbox'?input.checked:input.value});const payload={id:item.id,name:data.name,type:el.querySelector('[name=type]').value,config:data.config};await api('/api/storage',{method:'POST',body:JSON.stringify(payload)});toast('Storage target saved');closeForms();await loadAll()},'Saving storage…')}catch(e){toast(e.message,true)}}
}

function vaultbackCronName(value, names) {
  const values = String(value).split(',').map(part => part.trim());
  const label = part => {
    const step = part.match(/^\*\/(\d+)$/);
    if (step) return `every ${step[1]} ${names.unit}${step[1] === '1' ? '' : 's'}`;
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) return `${names.get(range[1])} through ${names.get(range[2])}`;
    if (/^\d+$/.test(part)) return names.get(part);
    return part;
  };
  return values.map(label).join(', ');
}

function vaultbackCronHuman(expression) {
  const parts = String(expression || '').trim().split(/\s+/);
  if (parts.length !== 5 || parts.some(part => !part)) return 'Enter five fields: minute, hour, day of month, month, and day of week.';

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const weekdays = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const monthName = value => /^\d+$/.test(value) ? (months[Number(value) - 1] || value) : value;
  const weekdayName = value => /^\d+$/.test(value) ? (weekdays[Number(value) % 7] || value) : value;
  const minuteLabel = value => vaultbackCronName(value, { unit: 'minute', get: v => /^\d+$/.test(v) ? `minute ${v}` : v });
  const hourLabel = value => vaultbackCronName(value, { unit: 'hour', get: v => /^\d+$/.test(v) ? `hour ${v}` : v });
  const formatTime = /^\d+$/.test(minute) && /^\d+$/.test(hour)
    ? `at ${String(Number(hour)).padStart(2, '0')}:${String(Number(minute)).padStart(2, '0')}`
    : `at ${minuteLabel(minute)} of ${hourLabel(hour)}`;

  if (minute === '*/1' && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') return 'Every minute.';
  if (minute.match(/^\*\/\d+$/) && hour === '*' && dayOfMonth === '*' && month === '*' && dayOfWeek === '*') return `Every ${minute.slice(2)} minutes.`;
  if (dayOfMonth === '*' && month === '*' && dayOfWeek === '*' && /^\d+$/.test(minute) && /^\d+$/.test(hour)) return `Every day ${formatTime}.`;
  if (dayOfMonth === '*' && month === '*' && dayOfWeek !== '*' && /^\d+$/.test(minute) && /^\d+$/.test(hour)) return `Every ${vaultbackCronName(dayOfWeek, { unit: 'day', get: weekdayName })} ${formatTime}.`;
  if (dayOfMonth !== '*' && month === '*' && dayOfWeek === '*' && /^\d+$/.test(minute) && /^\d+$/.test(hour)) return `On day ${dayOfMonth} of every month ${formatTime}.`;
  if (dayOfMonth === '*' && month !== '*' && dayOfWeek === '*' && /^\d+$/.test(minute) && /^\d+$/.test(hour)) return `Every ${vaultbackCronName(month, { unit: 'month', get: monthName })} ${formatTime}.`;

  const dayText = dayOfMonth === '*' ? 'every day' : `on day ${dayOfMonth}`;
  const monthText = month === '*' ? '' : ` in ${vaultbackCronName(month, { unit: 'month', get: monthName })}`;
  const weekdayText = dayOfWeek === '*' ? '' : ` on ${vaultbackCronName(dayOfWeek, { unit: 'day', get: weekdayName })}`;
  return `${dayText}${monthText}${weekdayText}, ${formatTime}.`;
}

function vaultbackCronField(value) {
  return `<div class="field full cron-field"><label for="job-cron-expression">Cron expression <span class="cron-help" tabindex="0" role="img" aria-label="Cron format guide" data-tooltip="Five fields: minute hour day-of-month month day-of-week. Example: 0 2 * * * = every day at 02:00.">?</span></label><input id="job-cron-expression" name="cronExpression" type="text" value="${esc(value)}" autocomplete="off" spellcheck="false" placeholder="0 2 * * *"/><div id="cron-readable" class="cron-readable" aria-live="polite"></div><div class="cron-guide"><b>MINUTE</b> <b>HOUR</b> <b>DAY OF MONTH</b> <b>MONTH</b> <b>DAY OF WEEK</b><span>0–59&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;0–23&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;1–31&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;1–12&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;&nbsp;0–7</span></div></div>`;
}

function vaultbackAttachCronGuide(form) {
  const input = form.querySelector('#job-cron-expression');
  const readable = form.querySelector('#cron-readable');
  if (!input || !readable) return;
  const update = () => {
    const text = vaultbackCronHuman(input.value);
    readable.textContent = text;
    readable.classList.toggle('invalid', text.startsWith('Enter five fields'));
  };
  input.addEventListener('input', update);
  update();
}

function showJobForm(item = {}) {
  const el = $('#job-form');
  el.classList.remove('hidden');
  const selectedConnectionIds = item.databaseConnectionIds || (item.databaseConnectionId ? [item.databaseConnectionId] : []);
  const selectedStorageTargetIds = item.storageTargetIds || (item.storageTargetId ? [item.storageTargetId] : []);
  const renderPicker = (host, items, selected, name, label, searchPlaceholder) => {
    const selectedSet = new Set(selected.map(String));
    // A group of checkboxes: the visible heading names the group, the search box is named on its own.
    host.setAttribute('role', 'group');
    host.setAttribute('aria-labelledby', `${host.id}-label`);
    host.innerHTML = `<span class="field-label" id="${esc(host.id)}-label">${esc(label)}</span><input class="multi-select-search" type="search" placeholder="${esc(searchPlaceholder)}" aria-label="${esc(searchPlaceholder)}" autocomplete="off"><div class="multi-select-list"></div>`;
    const draw = () => {
      const query = String(host.querySelector('input[type="search"]')?.value || '').trim().toLowerCase();
      const visible = items.filter(item => !query || `${item.name} ${item.engine || ''} ${item.type || ''}`.toLowerCase().includes(query));
      host.querySelector('.multi-select-list').innerHTML = visible.length ? visible.map(item => `<label class="multi-select-item"><input type="checkbox" name="${name}" value="${esc(item.id)}" ${selectedSet.has(String(item.id)) ? 'checked' : ''}><span><b>${esc(item.name)}</b><small>${esc(item.engine || item.type || '')}</small></span></label>`).join('') : '<div class="empty">No matches.</div>';
    };
    host.querySelector('input[type="search"]').addEventListener('input', draw);
    host.addEventListener('change', event => { if (event.target.matches(`input[name="${name}"]`)) { if (event.target.checked) selectedSet.add(event.target.value); else selectedSet.delete(event.target.value); } });
    draw();
  };
  el.innerHTML = formShell(item.id ? 'Edit schedule' : 'Create schedule',
    field('Schedule name', 'name', item.name) +
    '<div id="job-connections" class="field full multi-select-field"></div>' +
    '<div id="job-storages" class="field full multi-select-field"></div>' +
    '<div id="job-database-scope" class="field full"><span class="hint">Loading available databases…</span></div>' +
    vaultbackCronField(item.cronExpression || '0 2 * * *') +
    field('Timezone', 'timezone', item.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone) +
    selectField('Backup layout', 'backupLayout', [['single', 'Single SQL file'], ['database', 'One SQL file per database (ZIP)'], ['table', 'One SQL file per table (ZIP)']], item.backupLayout || 'single') +
    '<div id="job-object-options" class="field full"></div>' +
    selectField('SQL INSERT style', 'insertMode', [['extended', 'Grouped rows (default)'], ['single-row', 'One row per INSERT']], item.insertMode || 'extended') +
    '<div class="field full"><span class="hint">One row per INSERT keeps each restore statement small, but creates more statements and may increase backup size and total restore time. This setting applies to new backups only.</span></div>' +
    selectField('Compression', 'compression', [['gzip', 'GZIP (.sql.gz)'], ['zip', 'ZIP archive (.zip)'], ['none', 'None (.sql)']], item.compression || 'gzip') +
    selectField('Backup encryption', 'backupEncryption', [['none', 'None'], ['aes-256-gcm', 'AES-256-GCM (recommended)']], item.backupEncryption || 'none') +
    field('Retention count', 'retentionCount', item.retentionCount || 7, 'number', 'min="1" max="365"') +
    field('Automatic retries', 'retryCount', item.retryCount ?? 0, 'number', 'min="0" max="10"') +
    field('Retry delay (seconds)', 'retryDelaySeconds', item.retryDelaySeconds || 300, 'number', 'min="30" max="86400"') +
    selectField('Overlapping run', 'overlapPolicy', [['skip', 'Skip while already running'], ['queue', 'Queue next run']], item.overlapPolicy || 'skip') +
    field('Missed-start grace (minutes)','missedStartGraceMinutes',item.missedStartGraceMinutes ?? 15,'number','min="1" max="1440"') +
    field('Maximum verified age (hours)','maxVerifiedAgeHours',item.maxVerifiedAgeHours ?? 26,'number','min="1" max="8760"') +
    field('Long-running warning (minutes)','longRunningWarningMinutes',item.longRunningWarningMinutes ?? 120,'number','min="1" max="10080"') +
    field('Filename prefix', 'filenamePrefix', item.filenamePrefix || 'database-backup') +
    selectField('Status', 'enabled', [['true', 'Active'], ['false', 'Paused']], item.enabled === false ? 'false' : 'true') +
    '<div class="field full"><span class="hint">Choose all databases or select specific databases from the list returned by the connection.</span></div>'
  );

  renderPicker($('#job-connections'), state.connections, selectedConnectionIds, 'connectionIds', 'Database connections', 'Search connections');
  renderPicker($('#job-storages'), state.storage, selectedStorageTargetIds, 'storageTargetIds', 'Storage targets', 'Search storage targets');

  const requirements=document.createElement('div');requirements.className='field full';$('#job-storages').after(requirements);
  const requiredValues=new Map((item.storageRequirements||[]).map(value=>[value.storageTargetId,value.required]));
  const drawRequirements=()=>{requirements.innerHTML='<b>Required destinations</b><p class="hint">Optional destinations do not determine required protection.</p>'+[...el.querySelectorAll('input[name="storageTargetIds"]:checked')].map(input=>`<label class="toggle-row"><input type="checkbox" data-required-storage="${esc(input.value)}" ${requiredValues.get(input.value)!==false?'checked':''}> Required: ${esc(executionName(input.value,'storage'))}</label>`).join('');};
  requirements.addEventListener('change',event=>{if(event.target.dataset.requiredStorage)requiredValues.set(event.target.dataset.requiredStorage,event.target.checked);});$('#job-storages').addEventListener('change',drawRequirements);drawRequirements();
  vaultbackAttachCronGuide(el);
  const layoutSelect = el.querySelector('[name="backupLayout"]');
  const compressionSelect = el.querySelector('[name="compression"]');
  const layoutHint = document.createElement('div');
  layoutHint.className = 'field full';
  layoutHint.innerHTML = '<span class="hint">Split layouts create a ZIP with DatabaseName/DatabaseName.sql or DatabaseName/TableName.sql entries. All tables are included for each selected database.</span>';
  compressionSelect?.closest('.field')?.after(layoutHint);
  const updateLayoutOptions = () => {
    const split = layoutSelect?.value !== 'single';
    if (compressionSelect) { if (split) compressionSelect.value = 'zip'; compressionSelect.disabled = split; }
    layoutHint.classList.toggle('hidden', !split);
    const current = {}; for (const [key, name] of Object.entries({ views: 'backupObjectViews', routines: 'backupObjectRoutines', triggers: 'backupObjectTriggers', events: 'backupObjectEvents' })) { const input = el.querySelector(`[name="${name}"]`); if (input) current[key] = input.checked; }
    renderJobObjectOptions(el, layoutSelect?.value || 'single', Object.keys(current).length ? current : (item.backupObjects || {}));
  };
  layoutSelect?.addEventListener('change', updateLayoutOptions);
  updateLayoutOptions();
  let firstLoad = true;
  const initialSelections = item.databaseSelections || selectedConnectionIds.map(connectionId => ({ connectionId, databases: item.databases || [] }));
  const readSelections = () => [...new Set([...el.querySelectorAll('input[name="databases"]:checked')].map(input => input.dataset.connectionId))].map(connectionId => ({ connectionId, databases: [...el.querySelectorAll(`input[name="databases"][data-connection-id="${CSS.escape(connectionId)}"]:checked`)].map(input => input.value) }));
  const loadDatabases = async () => {
    const ids = [...el.querySelectorAll('input[name="connectionIds"]:checked')].map(input => input.value);
    const selections = firstLoad ? initialSelections : readSelections();
    try {
      const groups = await Promise.all(ids.map(async id => {
        const connection = state.connections.find(value => value.id === id);
        const result = await api(`/api/connections/${encodeURIComponent(id)}/databases`);
        return { connectionId: id, name: connection?.name || id, databases: result.databases || [] };
      }));
      renderJobDatabaseScope(el, groups, selections, firstLoad ? (item.databaseScope || 'selected') : (el.querySelector('[name="databaseScope"]')?.value || 'selected'));
    } catch (e) {
      const detail = e.message === 'Internal server error' ? 'Check that the MySQL/MariaDB client and connection are reachable.' : e.message;
      el.querySelector('#job-database-scope').innerHTML = `<div class="callout">Unable to load databases: ${esc(detail)}</div>`;
    } finally {
      firstLoad = false;
    }
  };
  el.querySelector('#job-connections').addEventListener('change', loadDatabases);
  void loadDatabases();

  $('#save-form').onclick = async () => {
    const save = $('#save-form');
    try {
      await withButtonBusy(save, async () => {
      const form = el.querySelector('.form-shell');
      const f = new FormData(form);
      const data = Object.fromEntries(f);
      data.connectionIds = [...form.querySelectorAll('input[name="connectionIds"]:checked')].map(input => input.value);
      data.storageTargetIds = [...form.querySelectorAll('input[name="storageTargetIds"]:checked')].map(input => input.value);
      data.storageRequirements=data.storageTargetIds.map(storageTargetId=>({storageTargetId,required:requiredValues.get(storageTargetId)!==false}));
      for(const key of ['missedStartGraceMinutes','maxVerifiedAgeHours','longRunningWarningMinutes'])data[key]=Number(data[key]);
      data.databaseSelections = readSelections();
      data.databases = data.databaseSelections.flatMap(item => item.databases);
      data.databaseScope = form.querySelector('[name="databaseScope"]')?.value || 'selected';
      data.backupObjects = { views: Boolean(form.querySelector('[name="backupObjectViews"]')?.checked), routines: Boolean(form.querySelector('[name="backupObjectRoutines"]')?.checked), triggers: Boolean(form.querySelector('[name="backupObjectTriggers"]')?.checked), events: Boolean(form.querySelector('[name="backupObjectEvents"]')?.checked) };
      delete data.backupObjectViews; delete data.backupObjectRoutines; delete data.backupObjectTriggers; delete data.backupObjectEvents;
      // The database list filter is not a schedule field; the API rejects unknown properties.
      delete data.databaseSearch;
      data.retentionCount = Number(data.retentionCount);
      data.enabled = data.enabled === 'true';
      await api('/api/jobs', { method: 'POST', body: JSON.stringify({ id: item.id, ...data }) });
      toast('Schedule saved');
      closeForms();
      await loadAll();
      }, 'Saving schedule…');
    } catch (e) {
      toast(e.message, true);
    }
  };
}

const vaultbackViewRoutes = {
  '/': 'dashboard',
  '/overview': 'dashboard',
  '/databases': 'connections',
  '/connections': 'connections',
  '/storage': 'storage',
  '/schedules': 'jobs',
  '/jobs': 'jobs',
  '/history': 'runs',
  '/runs': 'runs',
  '/recovery': 'recovery',
  '/guide': 'guide',
  '/help': 'guide',
  '/settings': 'settings',
  '/sessions': 'sessions'
};

const vaultbackViewPaths = { dashboard: '/', connections: '/databases', storage: '/storage', jobs: '/schedules', runs: '/history', recovery: '/recovery', guide: '/guide', settings: '/settings', sessions: '/sessions' };

function vaultbackRouteView() {
  const path = window.location.pathname.replace(/\/+$/, '') || '/';
  return vaultbackViewRoutes[path] || 'not-found';
}

function setView(view, options = {}) {
  const previousView = state.currentView;
  const restrictedBeforeAuth = view === 'sessions' && state.csrf && state.role !== 'admin';
  const nextView = restrictedBeforeAuth ? 'not-found' : (view === 'not-found' ? 'not-found' : (vaultbackViewPaths[view] ? view : 'not-found'));
  state.currentView = nextView;
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('active', el.id === `view-${nextView}`));
  document.querySelectorAll('.nav-item').forEach(el => {
    const active = el.dataset.view === nextView;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  const title = { dashboard: 'Overview', connections: 'Databases', storage: 'Storage targets', jobs: 'Schedules', runs: 'Backup history', recovery: 'Recovery assurance', processes: 'Live processes', guide: 'Setup guide', settings: 'Settings', sessions: 'Sessions & rate limit', 'not-found': 'Page not found' }[nextView];
  $('#section-title').textContent = title;
  $('#section-eyebrow').textContent = { dashboard: 'OPERATIONS CENTER', connections: 'SOURCE DATABASES', storage: 'DELIVERY DESTINATIONS', jobs: 'AUTOMATION', runs: 'AUDIT TRAIL', recovery: 'RESILIENCE CENTER', processes: 'LIVE OPERATIONS', guide: 'HELP CENTER', settings: 'CONTROL PLANE', sessions: 'SECURITY CENTER', 'not-found': 'ERROR 404' }[nextView];
  document.title = `${title} · VaultBack`;
  if (options.history !== false) {
    const target = vaultbackViewPaths[nextView];
    const current = window.location.pathname.replace(/\/+$/, '') || '/';
    if (target && current !== target) {
      const method = options.replace ? 'replaceState' : 'pushState';
      window.history[method]({ view: nextView }, '', target);
    }
  }
  if (nextView === 'dashboard') { renderDashboard(); if (previousView !== 'dashboard' && state.csrf) void loadActiveExecutions(); }
  if (nextView === 'connections') renderConnections();
  if (nextView === 'storage') renderStorage();
  if (nextView === 'jobs') renderJobs();
  if (nextView === 'runs') {renderRuns();if(state.csrf){void loadExecutions();void loadProtection();}}
  if (nextView === 'recovery') { renderRecovery(); if (state.csrf) void loadRecovery(); }
  if (nextView === 'processes') { renderProcesses(); if (state.csrf) void loadLiveProcesses(); }
  if (nextView === 'settings') {
    if (previousView === 'settings' && typeof window.renderSettingsWorkspace === 'function') {
      const section = window.renderSettingsWorkspace();
      if (typeof window.activateSettingsSection === 'function') void window.activateSettingsSection(section);
    } else renderSettings();
  }
  if (nextView === 'recovery') {
    document.querySelector('#view-recovery .section-jump-nav')?.remove();
    initializeWorkspaceSections();
  }
  if (nextView === 'sessions' && state.role === 'admin') { renderSessionsWithUsage(); if (state.csrf) void loadSessions(); }
  syncLiveProcessPolling();
  syncSessionsRefreshPolling();
}

window.addEventListener('popstate', () => setView(vaultbackRouteView(), { history: false }));
setView(vaultbackRouteView(), { history: false });

const processStageLabels = { preparing: 'Preparing', dumping: 'Dumping database', compressing: 'Compressing', encrypting: 'Encrypting', verifying: 'Verifying archive', uploading: 'Uploading', rotating: 'Applying rotation', completed: 'Completed', failed: 'Failed' };
function processDuration(item) { const start = Date.parse(item.startedAt); const end = item.finishedAt ? Date.parse(item.finishedAt) : Date.now(); if (!Number.isFinite(start)) return '—'; const seconds = Math.max(0, Math.floor((end - start) / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`; }

function formShell(title, body) {
  return `<form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close dialog" data-action="dismissDialog">×</button><h3 id="form-dialog-title">${title}</h3><div class="form-grid">${body}</div><div class="form-actions"><button type="button" class="secondary" data-action="dismissDialog">Cancel</button><button type="button" class="primary" id="save-form">Save changes</button></div></form>`;
}


function formatCapacity(value) { if (value === null || value === undefined) return 'Unavailable'; if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`; if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`; return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`; }
function updateNotificationFields() {
  const provider = $('#notification-provider').value;
  const webhook = ['slack', 'teams', 'discord', 'generic'].includes(provider);
  $('#notification-webhook-fields').classList.toggle('hidden', !webhook);
  $('#notification-webhook-token-field')?.classList.toggle('hidden', provider !== 'generic');
  $('#notification-telegram-fields').classList.toggle('hidden', provider !== 'telegram');
  $('#notification-email-fields')?.classList.toggle('hidden', provider !== 'email');
  $('#notification-smtp-plaintext-warning')?.classList.toggle('hidden', provider !== 'email' || $('#notification-smtp-security').value !== 'none');
  const portField = $('#notification-smtp-port');
  if (portField) portField.placeholder = { tls: '465', starttls: '587', none: '25' }[$('#notification-smtp-security').value] || '587';
  const saved = state.notifications || {};
  const urlField = $('#notification-webhook-url');
  if (urlField) urlField.placeholder = saved.provider === provider && saved.webhookConfigured ? 'Saved. Leave blank to keep the current URL' : 'https://...';
  const hint = $('#notification-webhook-hint');
  if (hint) hint.textContent = saved.privateTargetsAllowed ? 'HTTPS only. Private intranet hosts are allowed on this server; link-local addresses stay blocked. Redirects are not followed.' : 'HTTPS only. The host must resolve to a public address; redirects are not followed.';
}
function renderNotificationSettingsForm() {
  const notificationForm = $('#notification-form');
  if (!notificationForm || notificationForm.dataset.dirty) return;
  const notification = state.notifications || {};
  const smtp = notification.smtp || {};
  $('#notification-enabled').checked = Boolean(notification.enabled);
  $('#notification-provider').value = notification.provider || 'discord';
  $('#notification-chat-id').value = notification.chatId || '';
  $('#notification-smtp-host').value = smtp.host || '';
  $('#notification-smtp-security').value = smtp.security || 'starttls';
  $('#notification-smtp-port').value = smtp.port || '';
  $('#notification-smtp-username').value = smtp.username || '';
  $('#notification-smtp-password').placeholder = smtp.passwordConfigured ? 'Saved. Leave blank to keep current' : 'Optional for unauthenticated relays';
  $('#notification-smtp-from').value = smtp.from || '';
  $('#notification-smtp-to').value = smtp.to || '';
  $('#notify-success').checked = Boolean(notification.events?.backup_success);
  $('#notify-failed').checked = notification.events?.backup_failed !== false;
  $('#notify-recovered').checked = notification.events?.backup_recovered !== false;
  $('#notify-missed').checked = notification.events?.backup_missed_start !== false;
  $('#notify-long-running').checked = notification.events?.backup_long_running !== false;
  $('#notify-stale').checked = notification.events?.backup_stale !== false;
  $('#notify-storage').checked = notification.events?.storage_failed !== false;
  $('#notify-capacity').checked = notification.events?.capacity_warning !== false;
  $('#notify-restore-failed').checked = notification.events?.restore_failed !== false;
  $('#notify-restore-success').checked = Boolean(notification.events?.restore_success);
  $('#notify-rehearsal-failed').checked = notification.events?.rehearsal_failed !== false;
  $('#notify-pitr-gap').checked = notification.events?.pitr_gap !== false;
  updateNotificationFields();
}
async function loadNotificationSettings() {
  try { state.notifications = await api('/api/settings/notifications'); renderNotificationSettingsForm(); }
  catch (error) { toast(error.message || 'Unable to load notification settings', true); }
}
function notificationSmtpPayload() {
  const port = Number($('#notification-smtp-port').value);
  return { host: $('#notification-smtp-host').value.trim(), security: $('#notification-smtp-security').value, ...(port ? { port } : {}), username: $('#notification-smtp-username').value.trim(), password: $('#notification-smtp-password').value, from: $('#notification-smtp-from').value.trim(), to: $('#notification-smtp-to').value.trim() };
}
async function sendTestNotification() {
  if ($('#notification-form')?.dataset.dirty) { toast('Save your notification changes before sending a test', true); return; }
  try { await withButtonBusy($('#test-notification'), async () => { await api('/api/settings/notifications/test', { method: 'POST', body: '{}' }); toast('Test notification sent. Check the destination.'); }, 'Sending…'); }
  catch (e) { toast(e.message, true); }
}
async function saveNotifications() { const button = $('#save-notifications'); try { await withButtonBusy(button, async () => { const provider = $('#notification-provider').value; await api('/api/settings/notifications', { method: 'POST', body: JSON.stringify({ enabled: $('#notification-enabled').checked, provider, webhookUrl: $('#notification-webhook-url').value, webhookToken: $('#notification-webhook-token').value, botToken: $('#notification-bot-token').value, chatId: $('#notification-chat-id').value, ...(provider === 'email' ? { smtp: notificationSmtpPayload() } : {}), events: { backup_success: $('#notify-success').checked, backup_failed: $('#notify-failed').checked, restore_success: $('#notify-restore-success')?.checked, restore_failed: $('#notify-restore-failed')?.checked, rehearsal_failed: $('#notify-rehearsal-failed')?.checked, pitr_gap: $('#notify-pitr-gap')?.checked, backup_recovered: $('#notify-recovered')?.checked, backup_missed_start: $('#notify-missed')?.checked, backup_long_running: $('#notify-long-running')?.checked, backup_stale: $('#notify-stale')?.checked, storage_failed: $('#notify-storage')?.checked, capacity_warning: $('#notify-capacity').checked } }) }); toast('Notification settings saved'); state.notifications = await api('/api/settings/notifications'); $('#notification-form').dataset.dirty = ''; $('#notification-webhook-url').value = ''; $('#notification-webhook-token').value = ''; $('#notification-bot-token').value = ''; $('#notification-smtp-password').value = ''; renderSettings(); }, 'Saving settings…'); } catch (e) { toast(e.message, true); } }
function renderEnvironmentSettings() {
  const panel = $('#environment-panel');
  if (!panel) return;
  const isAdmin = state.role === 'admin';
  panel.classList.toggle('hidden', !isAdmin);
  const info = state.environment;
  const select = $('#runtime-environment');
  const current = $('#environment-current');
  const badge = $('#environment-state-badge');
  const status = $('#environment-status');
  const save = $('#save-environment');
  const apply = $('#apply-environment');
  const configured = info?.configuredEnvironment || info?.currentEnvironment || 'development';
  if (select) { if (!select.dataset.dirty) select.value = configured; select.disabled = !state.isPrimary || !info; }
  if (current) current.textContent = info?.currentEnvironment ? info.currentEnvironment[0].toUpperCase() + info.currentEnvironment.slice(1) : 'Checking…';
  if (badge) { badge.textContent = info?.pendingRestart ? 'Restart required' : info?.currentEnvironment ? info.currentEnvironment[0].toUpperCase() + info.currentEnvironment.slice(1) : 'Checking'; badge.className = `tag ${info?.pendingRestart ? 'update-available' : ''}`; }
  if (status) { status.classList.toggle('hidden', !info?.pendingRestart); status.textContent = info?.pendingRestart ? `Saved as ${configured}. Restart VaultBack to activate this environment.` : ''; }
  if (save) save.classList.toggle('hidden', !state.isPrimary);
  if (apply) apply.classList.toggle('hidden', !state.isPrimary);
}
async function loadEnvironmentSettings() { if (state.role !== 'admin') return; try { state.environment = await api('/api/settings/environment'); renderEnvironmentSettings(); } catch (e) { state.environment = { error: e.message }; renderEnvironmentSettings(); } }
async function saveEnvironment(restart = false) {
  const button = restart ? $('#apply-environment') : $('#save-environment');
  const environment = $('#runtime-environment')?.value || 'development';
  if (restart && !await appDialog({ title: 'Apply environment and restart?', message: `VaultBack will switch to ${environment} mode and restart through the configured process manager. Production hides detailed server errors and enables rate limiting; development does not.`, confirmText: 'Save and restart', cancelText: 'Cancel', danger: environment === 'production' })) return;
  try { await withButtonBusy(button, async () => { const result = await api('/api/settings/environment', { method: 'POST', body: JSON.stringify({ environment, restart }) }); state.environment = result; $('#runtime-environment').dataset.dirty = ''; renderEnvironmentSettings(); toast(result.message || (restart ? 'Environment saved; restart requested' : 'Environment saved')); if (restart && result.ok) await confirmServerRestart(button); }, restart ? 'Applying…' : 'Saving…'); } catch (e) { toast(e.message, true); }
}
async function deleteUser(id, button = null) { if (!await confirmAction('Remove this user account? Existing sessions for the account will stop working.','Delete user')) return; try { await withButtonBusy(button, async()=>{ await api(`/api/auth/users/${encodeURIComponent(id)}`, { method: 'DELETE' }); await loadCollection('users'); toast('User deleted'); }, 'Deleting…'); } catch (e) { toast(e.message, true); } }
async function exportSafeConfig() { try { const data = await api('/api/settings/export'); const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }); const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `vaultback-config-${new Date().toISOString().slice(0, 10)}.json`; link.click(); URL.revokeObjectURL(link.href); toast('Safe configuration exported'); } catch (e) { toast(e.message, true); } }

function openSetupWizard() { const wizard = $('#setup-wizard'); wizard.innerHTML = `<div class="setup-wizard-card"><button class="modal-close" aria-label="Close guided setup" data-action="closeSetupWizard">×</button><span class="kicker">FIRST-TIME SETUP</span><h2>Let’s make your first backup</h2><p>Complete these four steps. You can leave and return at any time.</p><div class="wizard-step"><b>1. Add a database</b><span>Connect MySQL or MariaDB and test the credentials.</span><button class="secondary" data-action="closeSetupWizardAndView" data-arg="connections">Open Databases</button></div><div class="wizard-step"><b>2. Add storage</b><span>Choose local disk, FTP/FTPS, Synology, or cloud storage.</span><button class="secondary" data-action="closeSetupWizardAndView" data-arg="storage">Open Storage</button></div><div class="wizard-step"><b>3. Create a schedule</b><span>Select databases, time, retention, compression, and encryption.</span><button class="secondary" data-action="closeSetupWizardAndView" data-arg="jobs">Open Schedules</button></div><div class="wizard-step"><b>4. Run and verify</b><span>Run one backup manually, then check Backup history.</span><button class="secondary" data-action="closeSetupWizardAndView" data-arg="runs">Open History</button></div></div>`; wizard.classList.remove('hidden'); openDialog(wizard.querySelector('.setup-wizard-card'), { backdrop: wizard, bodyClass: 'setup-wizard-open', onDismiss: closeSetupWizard }); }
function closeSetupWizard() { const wizard = $('#setup-wizard'); wizard.classList.add('hidden'); releaseDialog(wizard.querySelector('.setup-wizard-card')); }

// The API never returns secret fields. On edit these inputs remain blank and
// the server preserves the existing encrypted value when blank is submitted.
function storageFields(type, c) {
  const keep = 'placeholder="Leave blank to keep current" autocomplete="new-password"';
  if (type === 'local') return field('Directory path', 'path', c.path || './data/backups', 'text', 'placeholder="./data/backups"');
  if (type === 'ftp') return field('Host', 'host', c.host || '') + field('Port', 'port', c.port || 21, 'number') + field('Username', 'username', c.username || '') + field('Password', 'password', '', 'password', keep) + field('Remote directory', 'remotePath', c.remotePath || '/backups') + selectField('Security', 'secure', [['false', 'FTP'], ['true', 'FTPS']], String(c.secure || false));
  if (type === 'webdav') return field('WebDAV URL', 'url', c.url || '', 'url') + field('Username', 'username', c.username || '') + field('Password', 'password', '', 'password', keep) + field('Bearer token', 'token', '', 'password', keep) + `<label class="field full checkbox-field"><span><input name="allowSelfSigned" type="checkbox" value="true" ${c.allowSelfSigned ? 'checked' : ''} /> Allow self-signed certificate <span class="optional">Less secure</span></span><small class="hint">Use only on a trusted private network. The safer option is using the NAS certificate hostname or installing its CA certificate on the VaultBack host.</small></label>`;
  if (type === 'google-drive') return field('Access token', 'accessToken', '', 'password', keep) + field('Refresh token', 'refreshToken', '', 'password', keep) + field('OAuth client ID', 'clientId', '') + field('OAuth client secret', 'clientSecret', '', 'password', keep) + field('Folder ID', 'folderId', c.folderId || '') + '<div class="field full"><span class="hint">For automatic token renewal, fill all four OAuth fields. Otherwise only an access token is needed until it expires.</span></div>';
  if (type === 's3') return field('Endpoint (optional)', 'endpoint', c.endpoint || '', 'url', 'placeholder="https://s3.example.com"') + field('Region', 'region', c.region || 'us-east-1') + field('Bucket', 'bucket', c.bucket || '') + field('Prefix', 'prefix', c.prefix || 'vaultback') + field('Access key ID', 'accessKeyId', '', 'text', keep) + field('Secret access key', 'secretAccessKey', '', 'password', keep) + `<label class="field checkbox-field"><span><input name="forcePathStyle" type="checkbox" value="true" ${c.forcePathStyle ? 'checked' : ''} /> Use path-style requests</span></label><label class="field full checkbox-field"><span><input name="objectLockRequired" type="checkbox" value="true" ${c.objectLockRequired ? 'checked' : ''} /> Require provider-enforced Object Lock</span><small class="hint">The bucket must have Object Lock enabled before you save this target. VaultBack will apply COMPLIANCE retention and will never delete objects through rotation.</small></label>${c.objectLockRequired ? field('Retention (days)', 'retentionDays', c.retentionDays || 30, 'number', 'min="1" max="3650"') : ''}`;
  return field('Access token', 'accessToken', '', 'password', keep) + field('Refresh token', 'refreshToken', '', 'password', keep) + field('OAuth client ID', 'clientId', '') + field('OAuth client secret', 'clientSecret', '', 'password', keep) + field('Tenant ID', 'tenantId', c.tenantId || 'common') + field('Remote path', 'remotePath', c.remotePath || 'vaultback/backup.sql.gz') + '<div class="field full"><span class="hint">Use common for personal accounts. Use your Microsoft Entra tenant ID for organization accounts.</span></div>';
}

function storageGuide(type) {
  const guides = {
    local: ['Local disk', 'Backups stay on the machine running VaultBack.', ['Use the app-managed backup directory or an approved deployment path.', 'Make sure the service account can create and write files there.', 'Save the target, then use Test on its storage card.'], 'Local paths are restricted to the application backup directory unless ALLOW_ANY_LOCAL_PATH=true is explicitly enabled.'],
    ftp: ['FTP / FTPS', 'Use a dedicated account limited to the backup directory.', ['Enter the server hostname, port, username, and password.', 'Choose FTPS whenever the server supports TLS.', 'Create the remote directory first, then use Test.'], 'Plain FTP exposes credentials and should only be used on a trusted private network.'],
    webdav: ['WebDAV / Synology', 'Synology NAS devices can receive backups through WebDAV.', ['Enable WebDAV Server on Synology and create a dedicated user.', 'Use the HTTPS WebDAV URL and the shared-folder path.', 'Enter the credentials or bearer token, then use Test.', 'Use the NAS certificate hostname instead of its IP address. If the NAS uses a private self-signed certificate, enable the explicit less-secure option in the form only on a trusted private network.'], 'Certificate verification is enabled by default. Prefer installing the NAS CA certificate or using a trusted certificate hostname; never disable verification for an internet-facing NAS.'],
    'google-drive': ['Google Drive', 'Use an access token for quick setup or refresh-token OAuth credentials for unattended schedules.', ['Create a Google Cloud OAuth client and grant only the Drive permission needed to upload backups.', 'Enter an access token, or enter refresh token, client ID, and client secret for automatic renewal.', 'Copy the folder ID from the Drive URL, then click Test.'], 'Tokens and OAuth secrets are encrypted before storage and are never returned to the browser.'],
    onedrive: ['OneDrive', 'Use Microsoft Graph OAuth credentials for scheduled uploads.', ['Register an app in Microsoft Entra ID and add delegated Files.ReadWrite permission.', 'Enter an access token, or refresh token, client ID, and client secret for automatic renewal.', 'Use common for personal accounts or enter your tenant ID, then click Test.'], 'Tokens and OAuth secrets are encrypted before storage and are never returned to the browser.'],
    s3: ['S3 / S3-compatible Object Lock', 'Use an S3 bucket for durable object storage. Object Lock is optional, but it is the only provider-enforced immutable mode currently supported by VaultBack.', ['Create the bucket with Object Lock enabled before configuring this target; AWS cannot enable it later on an existing bucket.', 'Grant the access key only bucket-scoped List, Get, Put, and (for mutable targets) Delete permissions.', 'Enter the bucket, region, endpoint if using a compatible provider, and credentials, then click Test.', 'Enable Require provider-enforced Object Lock only when the bucket test confirms Object Lock is enabled.'], 'COMPLIANCE retention cannot be shortened or deleted before the provider retention date. Keep the access key and bucket policy protected.']
  };
  const guide = guides[type] || guides.local;
  const links = type === 'webdav' ? '<p><a href="https://kb.synology.com/en-nz/DSM/tutorial/How_to_access_files_on_Synology_NAS_with_WebDAV" target="_blank" rel="noreferrer">Open Synology WebDAV instructions ↗</a></p>' : type === 'google-drive' ? '<p><a href="https://developers.google.com/identity/protocols/oauth2/web-server" target="_blank" rel="noreferrer">Open Google OAuth instructions ↗</a> · <a href="https://developers.google.com/oauthplayground/" target="_blank" rel="noreferrer">Open OAuth Playground ↗</a></p>' : type === 'onedrive' ? '<p><a href="https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow" target="_blank" rel="noreferrer">Open Microsoft OAuth instructions ↗</a> · <a href="https://learn.microsoft.com/en-us/graph/permissions-reference" target="_blank" rel="noreferrer">View Graph permissions ↗</a></p>' : type === 's3' ? '<p><a href="https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html" target="_blank" rel="noreferrer">Open S3 Object Lock documentation ↗</a></p>' : '';
  return `<details class="storage-guide" open><summary><span>How to configure ${guide[0]}</span><span class="guide-badge">Guide</span></summary><div class="storage-guide-body"><p>${guide[1]}</p><ol>${guide[2].map(step => `<li>${step}</li>`).join('')}</ol>${links}<div class="storage-guide-note">${guide[3]}</div></div></details>`;
}

function updateRoleUi() {
  const canConfigure = state.role === 'admin';
  ['new-connection', 'new-storage', 'new-job', 'new-recovery-plan', 'new-recovery-connection'].forEach(id => {
    const button = document.getElementById(id);
    if (button) { button.classList.toggle('hidden', !canConfigure); button.disabled = !canConfigure; }
  });
  document.querySelectorAll('.admin-only-nav').forEach(item => item.classList.toggle('hidden', !canConfigure));
  document.querySelectorAll('.admin-only-setting').forEach(item => item.classList.toggle('hidden', !canConfigure));
}

// Database, storage and schedule forms: rendered by `render`, then registered with the dialog manager,
// which asks before Escape, the backdrop or Cancel discards changed input.
function mountFormModal(id, render) {
  const root = document.getElementById('modal-root');
  const form = document.getElementById(id);
  if (!form) return;
  const opener = document.activeElement;
  if (root && form.parentElement !== root) root.appendChild(form);
  render();
  openDialog(form, { onDismiss: closeForms, guardUnsaved: true, labelledBy: 'form-dialog-title', opener });
}

function closeForms() { ['connection-form', 'storage-form', 'job-form'].forEach(id => { const form = document.getElementById(id); if (form) { form.classList.add('hidden'); form.innerHTML = ''; releaseDialog(form); } }); }

function editConnection(id) { mountFormModal('connection-form', () => showConnectionForm(state.connections.find(x => x.id === id))); }
function editStorage(id) { mountFormModal('storage-form', () => showStorageForm(state.storage.find(x => x.id === id))); }
function editJob(id) { mountFormModal('job-form', () => showJobForm(state.jobs.find(x => x.id === id))); }
document.getElementById('new-connection').onclick = () => { mountFormModal('connection-form', () => showConnectionForm()); };
document.getElementById('new-storage').onclick = () => { mountFormModal('storage-form', () => showStorageForm()); };
document.getElementById('new-job').onclick = () => { if (!state.connections.length || !state.storage.length) { toast('Add a database and storage target first', true); return; } mountFormModal('job-form', () => showJobForm()); };
document.getElementById('new-recovery-plan')?.addEventListener('click', openRecoveryPlanModal);
document.getElementById('refresh-recovery')?.addEventListener('click', () => void withButtonBusy(document.getElementById('refresh-recovery'), loadRecovery, 'Refreshing…'));
document.getElementById('enroll-fleet')?.addEventListener('click', enrollFleetServer);

function collectionQuery(key) { const options = state.list[key]; const params = new URLSearchParams({ page: String(options.page), pageSize: String(options.pageSize) }); if (options.search) params.set('search', options.search); if (options.status) params.set('status', options.status); return `?${params}`; }
function collectionControls(key, targetId, placeholder, withStatus = false) {
  const host = document.getElementById(targetId); if (!host || host.dataset.bound) return;
  host.innerHTML = `<div class="list-toolbar"><input id="${key}-search" type="search" placeholder="${placeholder}" aria-label="${placeholder}" autocomplete="off" /><select id="${key}-page-size" aria-label="${key} page size"><option value="25">25 per page</option><option value="50">50 per page</option><option value="100">100 per page</option></select>${withStatus ? `<select id="${key}-status" aria-label="Backup status"><option value="">All statuses</option><option value="success">Success</option><option value="failed">Failed</option><option value="running">Running</option></select>` : ''}<span id="${key}-summary" class="list-summary"></span></div>`;
  const search = document.getElementById(`${key}-search`); const size = document.getElementById(`${key}-page-size`); const status = withStatus ? document.getElementById(`${key}-status`) : null; if (!search || !size) { host.dataset.bound = '1'; return; } search.value = state.list[key].search || ''; size.value = String(state.list[key].pageSize); if (status) status.value = state.list[key].status || '';
  const refresh = () => { state.list[key].search = search.value.trim(); state.list[key].page = 1; if (status) state.list[key].status = status.value; void loadCollection(key); };
  search.addEventListener('input', () => { clearTimeout(vaultbackSearchTimers[key]); vaultbackSearchTimers[key] = setTimeout(refresh, 300); });
  size.addEventListener('change', () => { state.list[key].pageSize = Number(size.value); state.list[key].page = 1; void loadCollection(key); });
  if (status) status.addEventListener('change', refresh);
  host.dataset.bound = '1';
}
function renderCollectionPagination(key, targetId) {
  const host = document.getElementById(targetId); if (!host) return; const meta = state.meta[key] || { page: 1, pageSize: 25, pageCount: 1, total: 0 }; const first = meta.total ? ((meta.page - 1) * meta.pageSize) + 1 : 0; const last = Math.min(meta.total, meta.page * meta.pageSize); host.innerHTML = `<div class="pagination"><span>Showing ${first}–${last} of ${meta.total}</span><div><button class="small-button" data-page="first" ${meta.page <= 1 ? 'disabled' : ''}>First</button><button class="small-button" data-page="prev" ${meta.page <= 1 ? 'disabled' : ''}>Previous</button><b>Page ${meta.page} of ${meta.pageCount}</b><button class="small-button" data-page="next" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Next</button><button class="small-button" data-page="last" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Last</button></div></div>`; host.querySelectorAll('button[data-page]').forEach(button => button.onclick = () => { const action = button.dataset.page; state.list[key].page = action === 'first' ? 1 : action === 'last' ? meta.pageCount : action === 'prev' ? Math.max(1, meta.page - 1) : Math.min(meta.pageCount, meta.page + 1); void loadCollection(key); }); const summary = document.getElementById(`${key}-summary`); if (summary) summary.textContent = meta.total ? `${meta.total} total` : 'No matches'; }
async function loadCollection(key) {
  const result = await api(vaultbackCollectionEndpoints[key] + collectionQuery(key));
  const items = result.items || [];
  if (Object.hasOwn(state.pageData, key)) state.pageData[key] = items;
  else state[key] = items;
  state.meta[key] = result;
  if (key === 'connections') renderConnections();
  if (key === 'storage') renderStorage();
  if (key === 'jobs') renderJobs();
  if (key === 'runs') renderRuns();
  if (key === 'users') renderSettingsUserList();
  renderCollectionPagination(key, key + '-pagination');
  if (key === 'users') renderCollectionPagination(key, 'users-pagination');
}

async function loadAllReferenceItems(key) {
  const pageSize = 100;
  const items = [];
  let page = 1;
  let pageCount = 1;
  while (page <= pageCount) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    const result = await api(vaultbackCollectionEndpoints[key] + '?' + params);
    const pageItems = Array.isArray(result.items) ? result.items : [];
    items.push(...pageItems);
    pageCount = Math.max(1, Number(result.pageCount) || 1);
    if (!pageItems.length || items.length >= Number(result.total || 0)) break;
    page += 1;
  }
  return items;
}

async function loadReferenceData() {
  const [connections, storage, jobs] = await Promise.all(['connections', 'storage', 'jobs'].map(loadAllReferenceItems));
  state.connections = connections;
  state.storage = storage;
  state.jobs = jobs;
}

async function loadDashboardRuns() {
  const result = await api('/api/runs?page=1&pageSize=100');
  state.dashboard.runs = result.items || [];
  state.dashboard.runsMeta = result;
  renderDashboard();
}

function renderConnections() { collectionControls('connections', 'connections-controls', 'Search name, host, user, or database'); const el = $('#connections-list'); const actions = state.role === 'admin' ? c => `<button class="small-button" data-action="editConnection" data-arg="${esc(c.id)}">Edit</button><button class="small-button danger" data-action="deleteConnection" data-arg="${esc(c.id)}">Delete</button>` : () => '<span class="hint">Administrator access is required to change credentials.</span>'; el.innerHTML = state.pageData.connections.map(c => `<article class="card"><div class="card-top"><div><h3>${esc(c.name)}</h3><p>${esc(c.username)}@${esc(c.host)}:${c.port}</p></div><span class="tag">${esc(c.engine)}</span></div><div class="card-meta"><span>Credentials</span><b>Encrypted</b></div><div class="card-actions">${actions(c)}</div></article>`).join('') || '<div class="empty">No database connections match this search.</div>'; renderCollectionPagination('connections', 'connections-pagination'); }
function renderStorage() { collectionControls('storage', 'storage-controls', 'Search storage name or type'); const el = $('#storage-list'); const actions = state.role === 'admin' ? s => `<button class="small-button" data-action="checkStorageHealth" data-arg="${esc(s.id)}">Health check</button><button class="small-button" data-action="testStorage" data-arg="${esc(s.id)}">Test</button><button class="small-button" data-action="editStorage" data-arg="${esc(s.id)}">Edit</button><button class="small-button danger" data-action="deleteStorage" data-arg="${esc(s.id)}">Delete</button>` : s => `<button class="small-button" data-action="testStorage" data-arg="${esc(s.id)}">Test</button><span class="hint">Administrator access is required to change credentials.</span>`; el.innerHTML = state.pageData.storage.map(s => { const health = state.storageHealth.find(item => item.targetId === s.id); const healthLabel = health ? `${health.status === 'healthy' ? 'Healthy' : 'Unavailable'}${health.checkedAt ? ` · ${fmtDate(health.checkedAt)}` : ''}` : 'Not checked'; return `<article class="card"><div class="card-top"><div><h3>${esc(s.name)}</h3><p>${esc(storageDescription(s))}</p></div><span class="tag">${esc(s.type)}</span></div><div class="card-meta"><span>Credentials</span><b>Encrypted</b></div><div class="card-meta"><span>Health</span><b class="status ${health?.status === 'healthy' ? 'success' : health?.status === 'unavailable' ? 'failed' : ''}">${esc(healthLabel)}</b></div><div class="card-actions">${actions(s)}</div></article>`; }).join('') || '<div class="empty">No storage targets match this search.</div>'; renderCollectionPagination('storage', 'storage-pagination'); }
function renderJobs() { collectionControls('jobs', 'jobs-controls', 'Search schedule, database, storage, or cron'); const el = $('#jobs-list'); const admin = state.role === 'admin'; el.innerHTML = state.pageData.jobs.map(j => { const connectionIds = j.databaseConnectionIds || (j.databaseConnectionId ? [j.databaseConnectionId] : []); const storageIds = j.storageTargetIds || (j.storageTargetId ? [j.storageTargetId] : []); const databaseNames = connectionIds.map(id => state.connections.find(c => c.id === id)?.name || 'Missing database').join(', '); const storageNames = storageIds.map(id => state.storage.find(s => s.id === id)?.name || 'Missing target').join(', '); const configActions = admin ? `<button class="small-button" data-action="editJob" data-arg="${esc(j.id)}">Edit</button><button class="small-button danger" data-action="deleteJob" data-arg="${esc(j.id)}">Delete</button>` : ''; const layout = j.backupLayout === 'database' ? 'Per database' : j.backupLayout === 'table' ? 'Per table' : 'Single file'; const compression = j.compression === 'gzip' ? 'GZIP' : j.compression === 'zip' ? 'ZIP' : 'RAW'; return `<article class="card"><div class="card-top"><div><h3>${esc(j.name)}</h3><p>${esc(databaseNames || 'Missing database')} → ${esc(storageNames || 'Missing target')}</p></div><span class="tag">${j.enqueueErrorAt ? 'QUEUE ERROR' : j.enabled ? 'ACTIVE' : 'PAUSED'}</span></div>${j.enqueueErrorAt ? `<p class="callout" role="status">This schedule could not queue its backup ${esc(String(j.enqueueFailureCount || 0))} times in a row (error state since ${esc(fmtDate(j.enqueueErrorAt))}). It keeps retrying every minute; check its source connections and storage targets.</p>` : ''}<div class="card-meta"><span>${esc(j.cronExpression)} · ${esc(j.timezone)}</span><b>${layout} · ${compression} · ${j.retentionCount} kept</b></div><div class="card-meta"><span>SQL INSERTs</span><b>${j.insertMode === 'single-row' ? 'One row per INSERT' : 'Grouped rows'}</b></div><div class="card-meta"><span>Protection</span><b>${j.backupEncryption === 'aes-256-gcm' ? 'AES-256-GCM' : 'Archive only'}</b></div><div class="card-meta"><span>Next run</span><b>${fmtDate(j.nextRunAt)}</b></div><div class="card-actions">${admin ? `<button class="small-button" data-action="runJob" data-arg="${esc(j.id)}">Run now</button>` : ''}<button class="small-button" id="job-runs-button-${j.id}" data-action="viewJobRuns" data-arg="${esc(j.id)}">View backups</button>${configActions}</div><div id="job-runs-${j.id}" class="job-runs hidden"></div></article>`; }).join('') || '<div class="empty">No schedules match this search.</div>'; renderCollectionPagination('jobs', 'jobs-pagination'); }

function overviewDateLabel(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '—';
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const time = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (sameDay) return `Today ${time}`;
  if (date.toDateString() === tomorrow.toDateString()) return `Tomorrow ${time}`;
  return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} · ${time}`;
}

function overviewStatusLabel(status) {
  return status === 'success' ? 'Successful' : status === 'failed' ? 'Failed' : status === 'running' ? 'Running' : String(status || 'Unknown');
}

async function loadBackupActivity() {
  try { state.backupActivity = await api('/api/runs/activity?days=182'); } catch { state.backupActivity = null; }
  renderBackupActivity();
}

function backupActivityDateLabel(value) {
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) ? date.toLocaleDateString([], { dateStyle: 'long', timeZone: 'UTC' }) : value;
}

let backupActivityHoveredCell = null;
let backupActivityTooltipTarget = null;
function showBackupActivityTooltip(target) {
  if (!(target instanceof HTMLElement)) return;
  let tooltip = document.getElementById('backup-activity-tooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.id = 'backup-activity-tooltip';
    tooltip.className = 'backup-activity-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    tooltip.hidden = true;
    document.body.appendChild(tooltip);
  }

  const success = Number(target.dataset.tooltipSuccess || 0);
  const failed = Number(target.dataset.tooltipFailed || 0);
  const running = Number(target.dataset.tooltipRunning || 0);
  const completed = success + failed;
  const rate = completed > 0 ? `${Math.round(success / completed * 100)}% success rate` : 'No completed runs';
  tooltip.innerHTML = `<div class="backup-activity-tooltip-head"><strong>${esc(target.dataset.tooltipDate)}</strong><span class="backup-activity-tooltip-rate ${failed > 0 ? 'has-failures' : ''}">${esc(rate)}</span></div>${completed || running ? `<div class="backup-activity-tooltip-stats"><div><i class="is-success"></i><span>Successful</span><b>${success}</b></div><div><i class="is-failed"></i><span>Failed</span><b>${failed}</b></div>${running ? `<div><i class="is-running"></i><span>Running</span><b>${running}</b></div>` : ''}</div>` : '<p class="backup-activity-tooltip-empty">No backups ran on this day.</p>'}`;
  if (backupActivityTooltipTarget && backupActivityTooltipTarget !== target) backupActivityTooltipTarget.removeAttribute('aria-describedby');
  backupActivityTooltipTarget = target;
  tooltip.hidden = false;
  tooltip.setAttribute('aria-hidden', 'false');
  target.setAttribute('aria-describedby', tooltip.id);

  const cell = target.getBoundingClientRect();
  const bounds = tooltip.getBoundingClientRect();
  const edge = 12;
  const gap = 10;
  const below = cell.top < bounds.height + gap + edge;
  const left = Math.max(edge, Math.min(window.innerWidth - bounds.width - edge, cell.left + cell.width / 2 - bounds.width / 2));
  const top = Math.max(edge, Math.min(window.innerHeight - bounds.height - edge, below ? cell.bottom + gap : cell.top - bounds.height - gap));
  const arrow = Math.max(14, Math.min(bounds.width - 14, cell.left + cell.width / 2 - left));
  tooltip.classList.toggle('below', below);
  tooltip.style.left = `${left}px`;
  tooltip.style.top = `${top}px`;
  tooltip.style.setProperty('--backup-tooltip-arrow-left', `${arrow}px`);
  requestAnimationFrame(() => { if (!tooltip.hidden) tooltip.classList.add('visible'); });
}

function hideBackupActivityTooltip(target) {
  const tooltip = document.getElementById('backup-activity-tooltip');
  if (target && backupActivityTooltipTarget && backupActivityTooltipTarget !== target) return;
  const describedTarget = backupActivityTooltipTarget || target;
  if (tooltip && describedTarget?.getAttribute('aria-describedby') === tooltip.id) describedTarget.removeAttribute('aria-describedby');
  backupActivityTooltipTarget = null;
  if (!tooltip || tooltip.hidden) return;
  tooltip.classList.remove('visible', 'below');
  tooltip.setAttribute('aria-hidden', 'true');
  tooltip.hidden = true;
}

document.addEventListener('pointerover', event => {
  if (event.pointerType === 'touch') return;
  const target = event.target instanceof Element ? event.target.closest('.backup-activity-cell:not(.is-padding)') : null;
  if (!target) return;
  backupActivityHoveredCell = target;
  showBackupActivityTooltip(target);
});
document.addEventListener('pointerout', event => {
  const target = event.target instanceof Element ? event.target.closest('.backup-activity-cell:not(.is-padding)') : null;
  if (!target || target.contains(event.relatedTarget)) return;
  if (backupActivityHoveredCell === target) backupActivityHoveredCell = null;
  if (document.activeElement !== target) hideBackupActivityTooltip(target);
});
document.addEventListener('focusin', event => {
  const target = event.target instanceof Element ? event.target.closest('.backup-activity-cell:not(.is-padding)') : null;
  if (target) showBackupActivityTooltip(target);
});
document.addEventListener('focusout', event => {
  const target = event.target instanceof Element ? event.target.closest('.backup-activity-cell:not(.is-padding)') : null;
  if (target && backupActivityHoveredCell !== target) hideBackupActivityTooltip(target);
});
document.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target.closest('.backup-activity-cell:not(.is-padding)') : null;
  if (target) hideBackupActivityTooltip(target);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') hideBackupActivityTooltip();
});
window.addEventListener('scroll', () => hideBackupActivityTooltip(), true);
window.addEventListener('resize', () => hideBackupActivityTooltip());

function renderBackupActivity() {
  const root = $('#overview-backup-activity');
  const data = state.backupActivity;
  if (!root) return;
  if (!data?.days?.length) { root.innerHTML = '<div class="overview-empty"><b>No backup activity yet</b><span>Successful backup days will appear here after the first run.</span></div>'; return; }
  const first = new Date(`${data.days[0].date}T00:00:00Z`);
  const leading = Number.isFinite(first.getTime()) ? first.getUTCDay() : 0;
  const cells = [...Array(leading).fill(null), ...data.days];
  while (cells.length % 7) cells.push(null);
  const cellMarkup = cells.map(day => {
    if (!day) return '<span class="backup-activity-cell is-padding" aria-hidden="true"></span>';
    const success = Number(day.success || 0); const failed = Number(day.failed || 0); const running = Number(day.running || 0);
    const total = Number(day.total || success + failed + running);
    const completed = success + failed;
    const completedRate = completed > 0 ? success / completed : 0;
    const status = total === 0 ? 'is-empty' : completed === 0 && running > 0 ? 'is-running' : completedRate > 0.5 ? 'is-success' : 'is-failed';
    const intensity = status === 'is-success' ? (completedRate - 0.5) / 0.5 : status === 'is-failed' ? (0.5 - completedRate) / 0.5 : 1;
    const opacity = Math.max(0.24, Math.min(1, intensity));
    const style = status === 'is-success' || status === 'is-failed' ? ` style="--backup-activity-opacity:${opacity.toFixed(2)}"` : '';
    const rateLabel = total > 0 ? `${Math.round(completedRate * 100)}% completed success rate` : 'No backup actions';
    const label = `${backupActivityDateLabel(day.date)}: ${rateLabel}; ${success} successful, ${failed} failed${running ? `, ${running} running` : ''}`;
    return `<button type="button" class="backup-activity-cell ${status}"${style} data-tooltip-date="${esc(backupActivityDateLabel(day.date))}" data-tooltip-success="${success}" data-tooltip-failed="${failed}" data-tooltip-running="${running}" aria-label="${esc(label)}" data-action="setView" data-arg="runs"></button>`;
  }).join('');
  const successTotal = Number(data.successTotal || 0); const failedTotal = Number(data.failedTotal || 0);
  root.innerHTML = `<div class="backup-activity-summary"><span><b>${successTotal}</b> successful backup${successTotal === 1 ? '' : 's'}</span><span><b>${failedTotal}</b> failed${failedTotal === 1 ? '' : ' runs'}</span><span class="backup-activity-legend"><i class="is-success"></i>Success <i class="is-failed"></i>Failed <i class="is-empty"></i>No run</span></div><div class="backup-activity-calendar"><div class="backup-activity-weekdays" aria-hidden="true"><span>S</span><span>M</span><span>T</span><span>W</span><span>T</span><span>F</span><span>S</span></div><div class="backup-activity-grid" role="grid" aria-label="Backup activity for the last 26 weeks">${cellMarkup}</div></div><p class="backup-activity-note">${esc(data.from)} to ${esc(data.to)} · Select a day to open backup history.</p>`;
}

function renderOverviewOperations() {
  const runningRoot = $('#overview-running');
  const storageRoot = $('#overview-storage-readiness');
  if (!runningRoot || !storageRoot) return;
  const active = state.processes.filter(item => item.status === 'running');
  const fresh = state.operationsProcessesAt && Date.now() - state.operationsProcessesAt < 30000;
  $('#operations-live-summary').textContent = !fresh ? 'Live status unavailable — waiting for an update' : active.length ? `${active.length} process${active.length === 1 ? '' : 'es'} running` : 'No processes running';
  runningRoot.innerHTML = active.slice(0, 5).map(item => `<div class="operations-row"><div><b>${esc(item.jobName || 'Backup process')}</b><small>${esc(processStageLabels[item.stage] || item.stage || 'Processing')}${fresh ? '' : ' · Last known status'}</small></div><span>${esc(processDuration(item))}</span></div>`).join('') || `<p class="hint">${fresh ? 'The next scheduled jobs appear below.' : 'Open process details to refresh. No idle state is assumed.'}</p>`;
  renderOverviewExecutionQueue(runningRoot);
  const schedules = state.jobs.filter(job => job.enabled && job.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt));
  storageRoot.innerHTML = state.storage.map(target => {
    const job = schedules.find(item => (item.storageTargetIds || [item.storageTargetId]).includes(target.id));
    const health = state.storageHealth.find(item => item.targetId === target.id);
    const estimate = job ? estimateNextBackup(job, target.id, state.dashboard.runs || [], health) : { status: 'unscheduled', reason: 'No upcoming backup uses this destination.' };
    const label = { 'estimated-fit': 'Estimated to fit', 'at-risk': 'Space at risk', unknown: 'Unknown', unscheduled: 'Not scheduled' }[estimate.status];
    const detail = estimate.estimatedBytes ? `${formatCapacity(estimate.estimatedBytes)} estimated · ${formatCapacity(estimate.freeBytes)} free` : estimate.reason;
    return `<div class="operations-row"><div><b>${esc(target.name)}</b><small>${esc(job ? job.name + ' · ' + overviewDateLabel(job.nextRunAt) : 'No upcoming backup')}</small><small>${esc(detail)}</small>${estimate.estimatedBytes ? `<small>Checked ${esc(fmtDate(health.checkedAt))}. ${esc(estimate.reason)}</small>` : ''}</div><span class="operations-readiness ${estimate.status}">${esc(label)}</span></div>`;
  }).join('') || '<p class="hint">Add a storage destination to assess capacity.</p>';
}

function renderDashboard() {
  renderOverviewOperations();
  const runsMeta = state.dashboard.runsMeta || {};
  const dashboardRuns = state.dashboard.runs || [];
  const totalJobs = state.jobs.length;
  const activeJobs = state.jobs.filter(job => job.enabled).length;
  const totalStorage = state.storage.length;
  document.querySelector('.workspace-workflow')?.classList.toggle('hidden', state.connections.length > 0 && totalStorage > 0 && totalJobs > 0);
  const success = Number(runsMeta.successTotal ?? dashboardRuns.filter(run => run.status === 'success').length);
  const failedTotal = Number(runsMeta.failedTotal ?? dashboardRuns.filter(run => run.status === 'failed').length);
  const failed = Number(runsMeta.attentionTotal ?? failedTotal);
  const resolvedFailures = Math.max(0, failedTotal - failed);
  const running = Number(runsMeta.runningTotal ?? dashboardRuns.filter(run => run.status === 'running').length);
  const activeSchedules = state.jobs.filter(job => job.enabled && job.nextRunAt).sort((a, b) => Date.parse(a.nextRunAt) - Date.parse(b.nextRunAt));
  const nextJob = activeSchedules[0];
  const latest = dashboardRuns[0];
  const health = failed > 0 ? 'Attention' : success > 0 ? 'Healthy' : 'Awaiting data';
  const healthDetail = failed > 0 ? `${failed} failed run${failed === 1 ? '' : 's'} need review` : resolvedFailures > 0 ? `${resolvedFailures} earlier failure${resolvedFailures === 1 ? '' : 's'} resolved by a later successful backup` : success > 0 ? `${success} successful run${success === 1 ? '' : 's'} recorded` : 'Run a schedule to verify delivery';
  const headline = failed > 0 ? 'Backup attention required.' : !state.connections.length || !totalStorage || !totalJobs ? 'Complete your backup setup.' : !success ? 'Ready for your first backup.' : 'Backups are on track.';
  const subtitle = failed > 0 ? 'Review the latest failure, confirm the destination is reachable, and retry when the cause is resolved.' : 'Watch running jobs, upcoming backups, and destination capacity from one place.';

  $('#overview-headline').textContent = headline;
  $('#overview-subtitle').textContent = subtitle;
  $('#metric-health').textContent = health;
  $('#metric-health-detail').textContent = healthDetail;
  $('.overview-health-card')?.classList.toggle('is-attention', failed > 0);
  $('#metric-jobs').textContent = activeJobs;
  $('#metric-jobs-detail').textContent = `${totalJobs} total schedule${totalJobs === 1 ? '' : 's'}`;
  $('#metric-storage').textContent = totalStorage;
  $('#metric-storage-detail').textContent = totalStorage ? 'configured delivery target' + (totalStorage === 1 ? '' : 's') : 'Add a destination to deliver backups';
  $('#metric-next').textContent = nextJob ? overviewDateLabel(nextJob.nextRunAt) : '—';
  $('#metric-next-detail').textContent = nextJob ? nextJob.name : 'No active schedule';

  $('#overview-upcoming').innerHTML = activeSchedules.slice(0, 4).map(job => {
    const storageNames = (job.storageTargetIds || [job.storageTargetId]).map(id => state.storage.find(target => target.id === id)?.name || 'Storage target missing').join(', ');
    return `<div class="overview-schedule-row"><span class="overview-schedule-dot"></span><div><b>${esc(job.name)}</b><small>${esc(storageNames)}</small></div><time>${esc(overviewDateLabel(job.nextRunAt))}</time></div>`;
  }).join('') || `<div class="overview-empty"><b>${totalJobs ? 'No active schedules' : 'No schedules yet'}</b><span>${totalJobs ? 'Enable a schedule to keep the next recovery point moving.' : 'Create a schedule after adding a database and storage target.'}</span><button type="button" class="small-button" data-action="setView" data-arg="jobs">Open schedules</button></div>`;

  if (latest) {
    const latestStatus = overviewStatusLabel(latest.status);
    const verification = latest.status === 'success' ? archiveCheckLabel(latest.verificationStatus) : latest.verificationStatus || 'Not verified';
    $('#overview-latest').innerHTML = `<div class="overview-latest-status ${latest.status === 'failed' ? 'is-failed' : latest.status === 'success' ? 'is-success' : 'is-running'}"><span class="status-dot"></span><b>${latestStatus}</b><time>${esc(fmtDate(latest.startedAt))}</time></div><h4>${esc(latest.jobName || 'Backup run')}</h4><p class="overview-artifact">${esc(latest.filename || latest.errorMessage || (latest.status === 'running' ? 'Backup is still running…' : 'No artifact recorded'))}</p><div class="overview-detail-grid"><div><span>Artifact size</span><b>${esc(fmtBytes(latest.sizeBytes))}</b></div><div><span>Verification</span><b>${esc(verification)}</b></div></div>${latest.status === 'failed' ? `<div class="overview-error">${esc(latest.errorMessage || 'The latest backup failed before an artifact was stored.')}</div>` : ''}`;
  } else {
    $('#overview-latest').innerHTML = '<div class="overview-empty"><b>No backup has run yet</b><span>Your first successful run becomes the recovery point shown here.</span><button type="button" class="small-button" data-action="setView" data-arg="jobs">Review schedules</button></div>';
  }

  $('#recent-runs').innerHTML = dashboardRuns.slice(0, 5).map(run => `<div class="activity"><span class="activity-mark ${run.status === 'failed' ? 'fail' : run.status === 'running' ? 'running' : ''}"></span><div><b>${esc(run.jobName || 'Backup run')} <span class="activity-status">${esc(overviewStatusLabel(run.status))}</span></b><small>${esc(run.filename || run.errorMessage || 'Backup in progress…')}</small></div><time>${esc(fmtDate(run.startedAt))}</time></div>`).join('') || '<div class="empty">No backup runs yet. Create a schedule to get started.</div>';

  const checks = [
    { ready: state.connections.length > 0, title: state.connections.length > 0 ? 'Source database configured' : 'Add a source database', detail: state.connections.length > 0 ? `${state.connections.length} connection${state.connections.length === 1 ? '' : 's'} available for schedules.` : 'Add MySQL or MariaDB credentials, then test the connection.', view: 'connections' },
    { ready: totalStorage > 0, title: totalStorage > 0 ? 'Delivery target configured' : 'Add a delivery target', detail: totalStorage > 0 ? `${totalStorage} destination${totalStorage === 1 ? '' : 's'} available for backup files.` : 'Choose local disk, FTP, WebDAV, Google Drive, or OneDrive.', view: 'storage' },
    { ready: activeJobs > 0, title: activeJobs > 0 ? 'Automated schedule is active' : totalJobs > 0 ? 'Enable a schedule' : 'Create an automated schedule', detail: activeJobs > 0 ? `${activeJobs} schedule${activeJobs === 1 ? '' : 's'} will create future recovery points.` : 'Run a test backup before relying on the schedule.', view: 'jobs' }
  ];
  if (failed > 0) checks.unshift({ ready: false, title: 'Review failed backup runs', detail: `${failed} failed run${failed === 1 ? '' : 's'} may need a retry or destination fix.`, view: 'runs' });
  if (running > 0) checks.unshift({ ready: true, title: `${running} backup${running === 1 ? '' : 's'} running now`, detail: 'Live progress is available from the process indicator.', view: 'processes' });
  if (failed === 0 && resolvedFailures > 0) checks.push({ ready: true, title: 'Earlier backup issues resolved', detail: `${resolvedFailures} failed run${resolvedFailures === 1 ? '' : 's'} remain in history, but a later backup completed successfully.`, view: 'runs' });
  $('#readiness').innerHTML = checks.slice(0, 4).map(check => `<button type="button" class="check-row ${check.ready ? 'is-ready' : 'is-attention'}" data-action="setView" data-arg="${esc(check.view)}"><span class="check-icon">${check.ready ? '✓' : '→'}</span><span><h4>${esc(check.title)}</h4><p>${esc(check.detail)}</p></span><span class="check-arrow">→</span></button>`).join('');
}
async function runJob(buttonOrId,id) { if(state.role!=='admin')return toast('Administrator access required',true);const targetId=id||buttonOrId;try {const result=await api(`/api/jobs/${encodeURIComponent(targetId)}/executions`,{method:'POST',body:'{}'});toast('Backup execution queued');await loadExecutions();setView('runs');await inspectExecution(result.id);}catch(error){toast(error.message,true);} }
async function retryRun(buttonOrId,id) {
  if(state.role!=='admin')return toast('Administrator access required',true);
  const targetId=id||buttonOrId;const run=state.pageData.runs.find(item=>item.id===targetId);
  const proceed=await appDialog({title:'Retry this backup pair?',message:run?`${run.connectionName||'Source database'} → ${run.storageTargetName||'Storage destination'}. ${run.errorMessage||'Inspect destination artifacts before retrying a failed backup.'}`:'This retries the original source/destination pair. Inspect the destination for incomplete artifacts before continuing.',confirmText:'Queue retry',cancelText:'Cancel'});if(!proceed)return;
  try{const result=await api(`/api/runs/${encodeURIComponent(targetId)}/retry-execution`,{method:'POST',body:'{}'});toast('Backup retry queued');await loadExecutions();setView('runs');if(result?.id)await inspectExecution(result.id);}catch(error){toast(error.message,true);}
}
async function showVerificationReport(id) { try { const reports = await api(`/api/runs/${encodeURIComponent(id)}/verification`); const latest = reports[0]; toast(latest ? `${latest.status}: ${latest.message}` : 'No verification report is available yet', latest?.status === 'failed'); } catch (e) { toast(e.message, true); } }

function isMobileSidebarViewport() {
  return window.matchMedia('(max-width: 767px)').matches;
}

function isTabletSidebarViewport() {
  return window.matchMedia('(min-width: 768px) and (max-width: 1023px)').matches;
}

function isSidebarCompact() {
  const shell = document.getElementById('app-shell');
  if (!shell) return false;
  if (isTabletSidebarViewport()) return !shell.classList.contains('sidebar-tablet-expanded');
  return shell.classList.contains('sidebar-collapsed');
}

function getSidebarFocusableElements() {
  const sidebar = document.querySelector('.sidebar');
  if (!sidebar) return [];
  return [...sidebar.querySelectorAll('button, a, input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(element => !element.disabled && !element.classList.contains('hidden') && element.getClientRects().length > 0);
}

function ensureSidebarTooltip() {
  let tooltip = document.getElementById('sidebar-tooltip');
  if (!tooltip) {
    tooltip = document.createElement('div');
    tooltip.id = 'sidebar-tooltip';
    tooltip.className = 'sidebar-tooltip';
    tooltip.setAttribute('role', 'tooltip');
    document.body.appendChild(tooltip);
  }
  return tooltip;
}

function hideSidebarTooltip() {
  const tooltip = document.getElementById('sidebar-tooltip');
  if (tooltip) tooltip.classList.remove('visible');
}

function showSidebarTooltip(target) {
  const shell = document.getElementById('app-shell');
  if (!shell || isMobileSidebarViewport() || !isSidebarCompact()) return;
  const text = target.dataset.tooltip || target.getAttribute('aria-label');
  if (!text) return;
  const tooltip = ensureSidebarTooltip();
  tooltip.textContent = text;
  tooltip.classList.add('visible');
  const bounds = target.getBoundingClientRect();
  const top = Math.max(10, Math.min(window.innerHeight - 48, bounds.top + (bounds.height / 2) - 18));
  tooltip.style.top = `${top}px`;
  tooltip.style.left = `${Math.min(window.innerWidth - 12, bounds.right + 12)}px`;
}

function bindSidebarTooltips() {
  document.querySelectorAll('.sidebar [data-tooltip]').forEach(target => {
    if (target.dataset.tooltipBound) return;
    target.dataset.tooltipBound = '1';
    target.addEventListener('pointerenter', () => showSidebarTooltip(target));
    target.addEventListener('pointerleave', hideSidebarTooltip);
    target.addEventListener('focus', () => showSidebarTooltip(target));
    target.addEventListener('blur', hideSidebarTooltip);
  });
}

function updateSidebarControls() {
  const shell = document.getElementById('app-shell');
  const toggle = document.getElementById('sidebar-toggle');
  const mobileToggle = document.getElementById('mobile-menu-toggle');
  if (!shell) return;
  const mobile = isMobileSidebarViewport();
  const compact = isSidebarCompact();
  const open = shell.classList.contains('sidebar-open');
  // Toggles keep a fixed accessible name and expose their state through aria-expanded. Inside the
  // mobile navigation dialog the same button only closes it, so it is named as a close button.
  if (toggle) {
    toggle.classList.toggle('hidden', mobile && !open);
    const name = mobile ? 'Close navigation' : 'Sidebar';
    if (mobile) toggle.removeAttribute('aria-expanded');
    else toggle.setAttribute('aria-expanded', String(!compact));
    toggle.setAttribute('aria-label', name);
    toggle.title = mobile ? name : (compact ? 'Expand sidebar' : 'Collapse sidebar');
    const text = toggle.querySelector('.sidebar-toggle-label');
    if (text) text.textContent = name;
    const icon = toggle.querySelector('[aria-hidden="true"]');
    if (icon) icon.textContent = mobile ? '×' : (compact ? '›' : '‹');
  }
  if (mobileToggle) {
    mobileToggle.setAttribute('aria-expanded', String(open));
    mobileToggle.setAttribute('aria-label', 'Navigation menu');
    mobileToggle.title = open ? 'Close navigation' : 'Open navigation';
    const icon = mobileToggle.querySelector('[aria-hidden="true"]');
    if (icon) icon.textContent = open ? '×' : '☰';
  }
}

function setSidebarCollapsed(collapsed) {
  const shell = document.getElementById('app-shell');
  if (!shell) return;
  const next = collapsed === true;
  document.documentElement.dataset.sidebar = next ? 'collapsed' : 'expanded';
  shell.classList.toggle('sidebar-collapsed', next);
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `vb_sidebar=${next ? 'collapsed' : 'expanded'}; Max-Age=31536000; Path=/; SameSite=Lax${secure}`;
  updateSidebarControls();
}

function setMobileSidebarOpen(open, restoreFocus = false) {
  const shell = document.getElementById('app-shell');
  const sidebar = document.getElementById('primary-navigation');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!shell) return;
  const next = Boolean(open) && isMobileSidebarViewport();
  shell.classList.toggle('sidebar-open', next);
  document.body.classList.toggle('sidebar-scroll-lock', next);
  if (sidebar) {
    sidebar.setAttribute('aria-hidden', String(!next && isMobileSidebarViewport()));
    // The closed off-canvas sidebar is hidden from assistive technology; inert also keeps its links out of the Tab order.
    sidebar.inert = !next && isMobileSidebarViewport();
    if (next) {
      sidebar.setAttribute('role', 'dialog');
      sidebar.setAttribute('aria-modal', 'true');
    } else {
      sidebar.removeAttribute('role');
      sidebar.removeAttribute('aria-modal');
    }
  }
  if (backdrop) {
    backdrop.classList.toggle('hidden', !next);
    backdrop.setAttribute('aria-hidden', String(!next));
  }
  updateSidebarControls();
  if (next) requestAnimationFrame(() => document.getElementById('sidebar-toggle')?.focus());
  if (!next && restoreFocus) document.getElementById('mobile-menu-toggle')?.focus();
}

function initializeSidebar() {
  const shell = document.getElementById('app-shell');
  const sidebar = document.querySelector('.sidebar');
  const toggle = document.getElementById('sidebar-toggle');
  const backdrop = document.getElementById('sidebar-backdrop');
  if (!shell || !sidebar || !toggle) return;
  let mobileToggle = document.getElementById('mobile-menu-toggle');
  if (!mobileToggle) {
    mobileToggle = document.createElement('button');
    mobileToggle.type = 'button';
    mobileToggle.id = 'mobile-menu-toggle';
    mobileToggle.className = 'mobile-menu-toggle';
    mobileToggle.setAttribute('aria-controls', 'primary-navigation');
    mobileToggle.setAttribute('aria-expanded', 'false');
    mobileToggle.setAttribute('aria-label', 'Navigation menu');
    mobileToggle.title = 'Open navigation';
    mobileToggle.innerHTML = '<span aria-hidden="true">☰</span>';
    const topbar = document.querySelector('.topbar');
    if (topbar) topbar.insertBefore(mobileToggle, topbar.firstChild);
  }
  shell.classList.remove('sidebar-tablet-expanded');
  setSidebarCollapsed(document.documentElement.dataset.sidebar === 'collapsed');
  toggle.onclick = () => {
    if (isMobileSidebarViewport()) setMobileSidebarOpen(false, true);
    else if (isTabletSidebarViewport()) {
      shell.classList.toggle('sidebar-tablet-expanded', isSidebarCompact());
      hideSidebarTooltip();
      updateSidebarControls();
    }
    else setSidebarCollapsed(!shell.classList.contains('sidebar-collapsed'));
  };
  mobileToggle.onclick = () => setMobileSidebarOpen(!shell.classList.contains('sidebar-open'));
  backdrop?.addEventListener('click', () => setMobileSidebarOpen(false, true));
  document.querySelectorAll('.nav-item').forEach(button => button.addEventListener('click', () => setMobileSidebarOpen(false, true)));
  bindSidebarTooltips();
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && shell.classList.contains('sidebar-open')) {
      event.preventDefault();
      setMobileSidebarOpen(false, true);
      return;
    }
    if (event.key === 'Tab' && shell.classList.contains('sidebar-open')) {
      const focusable = getSidebarFocusableElements();
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });
  window.addEventListener('resize', () => {
    hideSidebarTooltip();
    if (!isTabletSidebarViewport()) shell.classList.remove('sidebar-tablet-expanded');
    if (!isMobileSidebarViewport()) setMobileSidebarOpen(false);
    else if (!shell.classList.contains('sidebar-open')) setMobileSidebarOpen(false);
    updateSidebarControls();
  });
  if (isMobileSidebarViewport()) setMobileSidebarOpen(false);
  else { sidebar.setAttribute('aria-hidden', 'false'); sidebar.inert = false; }
  updateSidebarControls();
}

const themeToggle = document.getElementById('theme-toggle');
if (themeToggle) {
  themeToggle.onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  updateThemeButton();
}
initializeSidebar();
document.getElementById('refresh-runs').onclick = () => { const button = document.getElementById('refresh-runs'); void withButtonBusy(button, () => Promise.all([loadCollection('runs'), loadDashboardRuns(), loadBackupActivity()]), 'Refreshing…'); };
document.getElementById('refresh-processes').onclick = () => { const button = document.getElementById('refresh-processes'); void withButtonBusy(button, () => loadLiveProcesses(), 'Refreshing…'); };

async function viewJobRuns(id, refresh = false) { const host = document.getElementById(`job-runs-${id}`); const button = document.getElementById(`job-runs-button-${id}`); if (!host) return; if (!refresh && !host.classList.contains('hidden')) { host.classList.add('hidden'); if (button) button.textContent = 'View backups'; return; } host.classList.remove('hidden'); if (!vaultbackJobRunPages[id]) vaultbackJobRunPages[id] = { page: 1, pageSize: 25, search: '' }; const options = vaultbackJobRunPages[id]; host.innerHTML = '<div class="hint">Loading downloadable backups…</div>'; try { const params = new URLSearchParams({ page: String(options.page), pageSize: String(options.pageSize) }); if (options.search) params.set('search', options.search); const result = await api(`/api/jobs/${encodeURIComponent(id)}/runs?${params}`); if (button) button.textContent = 'Hide backups'; const first = result.total ? ((result.page - 1) * result.pageSize) + 1 : 0; const last = Math.min(result.total, result.page * result.pageSize); host.innerHTML = `<div class="job-runs-title">Downloadable backups · ${result.total} total</div><div class="list-toolbar"><input id="job-runs-search-${id}" type="search" placeholder="Search filename" value="${esc(options.search)}" autocomplete="off" /><span class="list-summary">Showing ${first}–${last}</span></div>${result.items.length ? `<div class="job-runs-list">${result.items.map(run => `<div class="job-run-row"><div><b>${esc(run.filename)}</b><small>${esc(run.connectionName || "Unknown source")} → ${esc(run.storageTargetName || "Unknown storage")} · ${fmtDate(run.startedAt)}</small></div><span>${fmtBytes(run.sizeBytes)} <button type="button" class="small-button" data-action="downloadRunArtifact" data-arg="${esc(run.id)}">Download</button></span></div>`).join('')}</div>` : '<div class="empty">No downloadable backups match this search.</div>'}<div class="pagination"><div><button class="small-button" id="job-runs-prev-${id}" ${result.page <= 1 ? 'disabled' : ''}>Previous</button><b>Page ${result.page} of ${result.pageCount}</b><button class="small-button" id="job-runs-next-${id}" ${result.page >= result.pageCount ? 'disabled' : ''}>Next</button></div></div>`; document.getElementById(`job-runs-search-${id}`).oninput = event => { clearTimeout(vaultbackSearchTimers[`job-${id}`]); vaultbackSearchTimers[`job-${id}`] = setTimeout(() => { options.search = event.target.value.trim(); options.page = 1; void viewJobRuns(id, true); }, 300); }; document.getElementById(`job-runs-prev-${id}`).onclick = () => { options.page = Math.max(1, options.page - 1); void viewJobRuns(id, true); }; document.getElementById(`job-runs-next-${id}`).onclick = () => { options.page = Math.min(result.pageCount, options.page + 1); void viewJobRuns(id, true); }; } catch (e) { host.innerHTML = `<div class="callout">Unable to load backups: ${esc(e.message)}</div>`; } }

async function exportFullConfig() { const password = $('#full-export-password').value; if (password.length < 16) { toast('Use an export password of at least 16 characters', true); return; } try { const response = await fetch('/api/settings/export/full', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-csrf-token': state.csrf }, body: JSON.stringify({ password }) }); if (!response.ok) { let message = 'Encrypted export failed'; try { const data = await response.json(); message = data.message || message; } catch {} throw new Error(message); } const blob = await response.blob(); const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = `vaultback-encrypted-export-${new Date().toISOString().slice(0, 10)}.json`; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000); $('#full-export-password').value = ''; toast('Encrypted migration package exported'); } catch (e) { toast(e.message, true); } }
async function importFullConfig() { const file = $('#full-import-file').files?.[0]; const password = $('#full-import-password').value; const currentPassword = $('#full-import-current-password').value; const confirmation = $('#full-import-confirmation').value.trim(); if (!file) { toast('Choose an encrypted VaultBack export package first', true); return; } if (password.length < 12) { toast('Enter the password used when the package was exported', true); return; } if (!currentPassword) { toast('Enter your current password to authorize the import', true); return; } if (confirmation !== 'REPLACE CONFIGURATION') { toast('Type REPLACE CONFIGURATION to confirm the import', true); return; } if (file.size > 256 * 1024 * 1024) { toast('The export package is too large', true); return; } try { const pkg = JSON.parse(await file.text()); const result = await api('/api/settings/import/full', { method: 'POST', body: JSON.stringify({ password, currentPassword, confirmation, package: pkg }) }); $('#full-import-file').value = ''; $('#full-import-password').value = ''; $('#full-import-current-password').value = ''; $('#full-import-confirmation').value = ''; toast(result.message || 'Import staged; restart VaultBack to activate it'); } catch (e) { toast(e.message, true); } }
function bindMigrationControls() { if (document.body.dataset.migrationBound) return; document.body.dataset.migrationBound = '1'; $('#export-full').onclick = () => void withButtonBusy($('#export-full'), exportFullConfig, 'Exporting…'); $('#import-full').onclick = () => void withButtonBusy($('#import-full'), importFullConfig, 'Importing…'); }
async function restoreRunFromHistory(id) { return openRestoreModal(id); }
function closeRestoreModal() { closeGuidedRestoreState(); const modal = $('#restore-modal'); if (modal) modal.remove(); releaseDialog(modal); }
function restorePreflightRequestKey(request) { return JSON.stringify([request.connectionId, request.mode, request.mode === 'new' ? request.databaseName || '' : '']); }
function renderRestorePreflight(report) {
  if (!report || !Array.isArray(report.checks)) return '<p class="callout" role="alert">The preflight returned no result. Run it again.</p>';
  const labels = { pass: 'Pass', warn: 'Warning', fail: 'Failed' };
  const count = value => value === null || value === undefined ? '—' : esc(String(value));
  const size = value => value === null || value === undefined ? '—' : Number(value) === 0 ? '0 B' : esc(fmtBytes(Number(value)));
  const checks = report.checks.map(check => `<li class="restore-preflight-${esc(check.status)}"><b>${esc(labels[check.status] || check.status)}</b> ${esc(check.message)}</li>`).join('');
  const targets = (Array.isArray(report.targets) ? report.targets : []).map(target => `<tr><td>${esc(target.database)}</td><td>${target.exists ? 'Exists' : 'Does not exist'}</td><td>${target.exists ? size(target.sizeBytes) : '—'}</td><td>${count(target.tables)}</td><td>${count(target.views)}</td><td>${count(target.routines)}</td><td>${count(target.triggers)}</td><td>${count(target.events)}</td></tr>`).join('');
  const objects = Object.entries(report.objects || {}).map(([database, names]) => { const list = Array.isArray(names) ? names : []; return `<li><b>${esc(database)}</b>: ${esc(list.slice(0, 50).join(', ') || 'none recorded')}${list.length > 50 ? ` and ${list.length - 50} more` : ''}</li>`; }).join('');
  const artifact = report.artifact || {}; const freeSpace = report.freeSpace || {}; const safetyDump = report.safetyDump || {};
  return `<h4>Restore preflight ${report.passed ? 'passed' : 'failed'}</h4>`
    + `<ul class="restore-preflight-checks">${checks}</ul>`
    + (targets ? `<div class="table-wrap"><table><caption>Destination databases</caption><thead><tr><th scope="col">Database</th><th scope="col">State</th><th scope="col">Size</th><th scope="col">Tables</th><th scope="col">Views</th><th scope="col">Routines</th><th scope="col">Triggers</th><th scope="col">Events</th></tr></thead><tbody>${targets}</tbody></table></div>` : '')
    + `<dl><dt>Artifact checksum</dt><dd>${artifact.checksum === 'recorded' ? `SHA-256 recorded (${esc(String(artifact.sha256 || '').slice(0, 16))}…); compared with the downloaded artifact before any change` : 'No SHA-256 recorded'}</dd>`
    + `<dt>Archive check at backup time</dt><dd>${esc(artifact.verificationStatus ? archiveCheckLabel(artifact.verificationStatus) : '—')}${artifact.verificationMessage ? ` · ${esc(artifact.verificationMessage)}` : ''}</dd>`
    + `<dt>Local free space (DATA_DIR)</dt><dd>${freeSpace.localBytes === null || freeSpace.localBytes === undefined ? 'Not measurable' : `${size(freeSpace.localBytes)} free; at least ${size(freeSpace.requiredLocalBytes)} needed`}</dd>`
    + '<dt>Destination free space</dt><dd>Not measurable over a database connection; check it on the database server</dd>'
    + `<dt>Safety dump</dt><dd>${safetyDump.required ? `${esc((safetyDump.databases || []).join(', '))} will be dumped and verified before the overwrite starts, and kept under ${esc(safetyDump.directory || 'DATA_DIR/safety-dumps')} (newest ${count(safetyDump.keep)} kept)` : 'Not needed: no existing database is overwritten'}</dd></dl>`
    + (objects ? `<details><summary>Objects recorded in the backup</summary><ul>${objects}</ul></details>` : '');
}
function openAdvancedRestoreModal(id) {
  const run = state.pageData.runs.find(item => item.id === id); if (!run) return toast('Backup run is no longer available', true);
  const restoreGeneration = guidedRestoreUi.generation; const canRename = run.databaseScope === 'selected' && Array.isArray(run.databases) && run.databases.length === 1; const targetNames = (Array.isArray(run.databases) ? run.databases : []).join(', '); const root = $('#modal-root');
  const connectionOptions = state.connections.map(connection => `<option value="${esc(connection.id)}" ${connection.id === run.databaseConnectionId ? 'selected' : ''}>${esc(connection.name)} · ${esc(connection.host)}:${esc(connection.port)}</option>`).join('');
  root.insertAdjacentHTML('beforeend', `<section id="restore-modal" class="form-panel" role="dialog" aria-modal="true" aria-labelledby="advanced-restore-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close restore dialog" data-action="closeRestoreModal">×</button><h3 id="advanced-restore-title">Advanced database restore</h3><p class="hint">Choose the destination server and whether the backup should replace its original database names or be restored under a new name. Run the preflight before restoring.</p><div class="form-grid"><div class="field full"><label for="restore-connection">Destination database connection</label><select id="restore-connection">${connectionOptions}</select></div><div class="field full"><label for="restore-mode">Restore mode</label><select id="restore-mode"><option value="new" ${canRename ? 'selected' : 'disabled'}>Restore as a new database name${canRename ? '' : ' — only available for one-database backups'}</option><option value="overwrite"${canRename ? '' : ' selected'}>Restore original database names (overwrites data)</option></select></div><div id="restore-new-fields" class="field full hidden"><label for="restore-database-name">New database name</label><input id="restore-database-name" placeholder="example_restored" pattern="[A-Za-z0-9_]{1,64}" /><small class="hint">Letters, numbers, and underscores only. The name must not exist yet on the destination.</small></div><div id="restore-overwrite-fields" class="field full hidden"><label for="restore-confirm-name">Type ${esc(targetNames)} to confirm the overwrite</label><input id="restore-confirm-name" autocomplete="off" spellcheck="false" placeholder="${esc(targetNames)}" /><small class="hint">Overwrite is refused on the source connection this backup was taken from. An existing database is dumped and verified before it is overwritten.</small></div><div id="restore-warning" class="callout dependency-warning full"></div><div id="restore-preflight" class="restore-preflight full" aria-live="polite"><p class="hint">Run the preflight to check the destination. Restore stays disabled until the preflight passes for the selected destination and mode.</p></div></div><div class="form-actions"><button type="button" class="secondary" data-action="closeRestoreModal">Cancel</button><button type="button" class="secondary" id="restore-preflight-run">Run preflight</button><button type="button" class="primary" id="restore-submit" disabled>Restore backup</button></div></form></section>`);
  openDialog($('#restore-modal'), { onDismiss: closeRestoreModal, initialFocus: '.modal-close' });
  const mode = $('#restore-mode'); const fields = $('#restore-new-fields'); const overwriteFields = $('#restore-overwrite-fields'); const warning = $('#restore-warning'); const preflightArea = $('#restore-preflight'); const preflightButton = $('#restore-preflight-run');
  let passedKey = ''; let preflightRequest = 0;
  const currentRequest = () => mode.value === 'new' ? { connectionId: $('#restore-connection').value, mode: 'new', databaseName: $('#restore-database-name').value.trim() } : { connectionId: $('#restore-connection').value, mode: mode.value };
  const invalidate = () => { if (!passedKey && !preflightRequest) return; passedKey = ''; preflightRequest += 1; $('#restore-submit').disabled = true; preflightArea.innerHTML = '<p class="hint">The destination or mode changed. Run the preflight again.</p>'; };
  const update = () => { const renamed = mode.value === 'new'; fields.classList.toggle('hidden', !renamed); overwriteFields.classList.toggle('hidden', renamed); warning.innerHTML = renamed ? '<b>Restores into a new database</b><br>VaultBack creates the new database and refuses the restore if the name already exists. If the restore fails, the database it created is dropped.' : '<b>Destructive action</b><br>This overwrites the latest data in the destination database(s). VaultBack first stores a verified safety dump of each existing database under DATA_DIR and does not start the overwrite if that dump fails. Confirm that you selected the correct destination.'; };
  mode.onchange = () => { update(); invalidate(); }; $('#restore-connection').onchange = invalidate; $('#restore-database-name').oninput = invalidate; update();
  preflightButton.onclick = async () => {
    const request = currentRequest();
    if (request.mode === 'new' && !/^[A-Za-z0-9_]{1,64}$/.test(request.databaseName)) return toast('Enter a valid new database name before running the preflight', true);
    if (request.mode !== 'new' && request.mode !== 'overwrite') return toast('Choose a restore mode', true);
    const key = restorePreflightRequestKey(request); const token = ++preflightRequest; const submit = $('#restore-submit');
    passedKey = ''; submit.disabled = true; preflightButton.disabled = true; preflightArea.innerHTML = '<p class="hint">Checking the destination…</p>';
    try {
      const report = await api(`/api/runs/${encodeURIComponent(id)}/restore/preflight`, { method: 'POST', body: JSON.stringify(request) });
      if (guidedRestoreUi.generation !== restoreGeneration || token !== preflightRequest) return;
      preflightArea.innerHTML = renderRestorePreflight(report);
      passedKey = report && report.passed === true ? key : '';
      submit.disabled = !passedKey;
    } catch (e) { if (guidedRestoreUi.generation === restoreGeneration && token === preflightRequest) preflightArea.innerHTML = `<p class="callout" role="alert">The preflight could not run: ${esc(e.message)}</p>`; }
    finally { if (preflightButton.isConnected) preflightButton.disabled = false; }
  };
  $('#restore-submit').onclick = async () => {
    const submit = $('#restore-submit'); const connectionId = $('#restore-connection').value; let request;
    if (mode.value === 'new') { const newName = $('#restore-database-name').value.trim(); if (!/^[A-Za-z0-9_]{1,64}$/.test(newName)) return toast('Enter a valid new database name', true); request = { connectionId, mode: 'new', databaseName: newName }; }
    else if (mode.value === 'overwrite') { const typed = $('#restore-confirm-name').value.split(',').map(name => name.trim()).filter(Boolean).join(', '); if (!targetNames || typed !== targetNames) return toast(`Type ${targetNames || 'the target database name'} to confirm the overwrite`, true); const sourceConnection = state.connections.find(item => item.id === run.databaseConnectionId); const chosen = state.connections.find(item => item.id === connectionId); if (connectionId === run.databaseConnectionId || (sourceConnection && chosen && String(sourceConnection.host).toLowerCase() === String(chosen.host).toLowerCase() && Number(sourceConnection.port) === Number(chosen.port))) return toast('Overwrite of the source database is refused. Restore as a new database name or choose another destination.', true); request = { connectionId, mode: 'overwrite', confirmDatabaseName: typed }; }
    else return toast('Choose a restore mode', true);
    if (!passedKey || passedKey !== restorePreflightRequestKey(request)) { submit.disabled = true; return toast('Run the preflight for this destination and mode, and let it pass, before restoring', true); }
    const destination = state.connections.find(item => item.id === request.connectionId);
    if (!await appDialog({ title: 'Confirm production restore', message: `Restore ${run.filename || run.id} on ${destination?.name || request.connectionId} (${destination?.host || 'destination'}). Mode: ${request.mode === 'new' ? 'new database ' + request.databaseName : 'overwrite ' + targetNames}. ${request.mode === 'new' ? 'No existing database is changed.' : 'Existing destination data will be overwritten after a verified safety dump is stored.'} This is separate from the isolated rehearsal.`, confirmText: request.mode === 'new' ? 'Restore as new database' : 'Overwrite destination data', cancelText: 'Cancel', danger: request.mode !== 'new' })) return;
    if (guidedRestoreUi.generation !== restoreGeneration || !submit.isConnected) return;
    submit.disabled = true;
    try { const result = await api(`/api/runs/${encodeURIComponent(id)}/restore`, { method: 'POST', body: JSON.stringify(request) }); if (guidedRestoreUi.generation === restoreGeneration) closeRestoreModal(); toast(result.message || `Restore completed on ${result.destination}${result.safetyDump ? `. Safety dump stored at ${result.safetyDump.path}` : ''}`); }
    catch (e) { toast(e.message, true); if (submit.isConnected) submit.disabled = false; }
  };
}
function archiveCheckLabel(status) { return status === 'passed' ? 'Archive verified' : status === 'header-readable' ? 'Unverified · Header readable' : status === 'expired' ? 'Expired' : 'Unverified'; }
function renderRuns() { collectionControls('runs', 'runs-controls', 'Search schedule, filename, or error', true); const section = $('#view-runs'); const header = section.querySelector('thead tr'); if (header && !header.querySelector('[data-verification]')) header.insertAdjacentHTML('beforeend', '<th data-verification>Verification</th><th>Action</th>'); $('#runs-table').innerHTML = state.pageData.runs.map(r => `<tr><td><b>${esc(r.jobName)}${r.connectionName ? ` · ${esc(r.connectionName)}` : ""}</b><br><small>${esc(r.filename || r.errorMessage || '—')}</small><small>${esc(r.storageTargetName || "")} · ${esc(r.databaseScope || "scope unknown")} · ${esc(r.backupLayout || "layout unknown")}</small></td><td><span class="status ${esc(r.status)}">${esc(r.status)}</span></td><td>${fmtDate(r.startedAt)}</td><td>${fmtBytes(r.sizeBytes)}</td><td class="checksum">${r.sha256 ? esc(r.sha256.slice(0, 16)) + '…' : '—'}</td><td>${r.verificationStatus === 'passed' ? '<span class="verified">Archive verified</span>' : r.status === 'success' ? esc(archiveCheckLabel(r.verificationStatus)) : esc(r.verificationStatus || '—')}</td><td>${r.status === 'success' ? `${state.role !== 'viewer' ? `<a class="small-button" href="/api/runs/${encodeURIComponent(r.id)}/download" download>Download</a>` : ''}<button class="small-button" data-action="showVerificationReport" data-arg="${esc(r.id)}">Report</button>${state.role === 'admin' ? `<button class="small-button" data-action="openRestoreModal" data-arg="${esc(r.id)}">Restore</button>` : ''}` : r.status === 'failed' && state.role === 'admin' ? `<button class="small-button" data-action="retryRun" data-arg="${esc(r.id)}">Retry</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="7" class="empty">No backup runs match this search.</td></tr>'; renderCollectionPagination('runs', 'runs-pagination'); }

function processStatusText(item) {
  return item.status === 'running' ? 'Running' : String(item.status || 'Unknown').replace(/^./, value => value.toUpperCase());
}

function processCardMarkup(item) {
  const active = item.status === 'running';
  const logs = (item.logs || []).slice(-24);
  const id = String(item.id || 'unknown');
  return `<article class="process-card ${esc(item.status || 'unknown')}" data-process-id="${esc(id)}"><div class="process-card-head"><div><span class="process-state ${active ? 'running' : esc(item.status || 'unknown')}"><span class="process-state-dot"></span>${esc(processStatusText(item))}</span><h3>${esc(item.jobName || 'Backup process')}</h3><small>Process ${esc(id.slice(0, 8))} · Started ${esc(fmtDate(item.startedAt))}</small></div><strong class="process-stage">${esc(processStageLabels[item.stage] || item.stage || 'Processing')}</strong></div><div class="process-meta"><span>Duration <b>${processDuration(item)}</b></span><span>Updated <b>${esc(fmtDate(item.updatedAt))}</b></span></div><div class="process-log" aria-live="polite">${logs.length ? logs.map(log => `<div>${esc(log)}</div>`).join('') : `<div class="process-log-empty">${item.logsHidden ? 'Process output is visible to administrators only.' : 'Waiting for process output…'}</div>`}</div></article>`;
}

function renderProcessList(element) {
  if (!element) return;
  const previousLogs = new Map([...element.querySelectorAll('.process-card')].map(card => {
    const log = card.querySelector('.process-log');
    if (!log) return [card.dataset.processId, null];
    const distanceFromBottom = log.scrollHeight - log.scrollTop - log.clientHeight;
    return [card.dataset.processId, { scrollTop: log.scrollTop, followBottom: distanceFromBottom <= 32 }];
  }));
  element.innerHTML = state.processes.length
    ? state.processes.map(processCardMarkup).join('')
    : '<div class="empty process-empty">No active or recent processes. Start a scheduled backup or use Run now to see live progress here.</div>';
  element.querySelectorAll('.process-card').forEach(card => {
    const log = card.querySelector('.process-log');
    if (!log) return;
    const previous = previousLogs.get(card.dataset.processId);
    if (!previous || previous.followBottom) log.scrollTop = log.scrollHeight;
    else log.scrollTop = Math.min(previous.scrollTop, log.scrollHeight);
  });
}

function renderProcesses() {
  renderProcessList($('#processes-list'));
  renderProcessList($('#process-modal-list'));
}

function renderProcessIndicator() {
  const button = $('#process-indicator');
  if (!button) return;
  const countElement = $('#process-indicator-count');
  const popoverCount = $('#process-popover-count');
  const list = $('#process-popover-list');
  const active = state.processes.filter(item => item.status === 'running');
  const preview = (active.length ? active : state.processes).slice(0, 3);
  const count = active.length;
  const label = `${count} running process${count === 1 ? '' : 'es'}`;
  if (countElement) countElement.textContent = String(count);
  button.classList.toggle('has-active', count > 0);
  button.setAttribute('aria-label', count ? label : 'No running processes');
  button.title = count ? label : 'No running processes';
  if (popoverCount) popoverCount.textContent = count ? `${count} running` : (state.processes.length ? 'No active processes' : 'No recent activity');
  if (list) list.innerHTML = preview.length ? preview.map(item => `<div class="process-popover-item"><span class="process-popover-dot ${item.status === 'running' ? 'running' : esc(item.status || 'unknown')}"></span><div><b>${esc(item.jobName || 'Backup process')}</b><small>${esc(processStatusText(item))} · ${esc(processStageLabels[item.stage] || item.stage || 'Processing')}</small></div></div>`).join('') : '<p class="process-popover-empty">No active processes</p>';
}

function openProcessModal() {
  const root = $('#process-modal-root');
  if (!root) return;
  $('#process-indicator-wrap')?.classList.remove('process-popover-closed');
  renderProcesses();
  root.classList.remove('hidden');
  root.setAttribute('aria-hidden', 'false');
  $('#process-indicator')?.setAttribute('aria-expanded', 'true');
  openDialog($('#process-modal'), { backdrop: root, bodyClass: 'process-modal-open', onDismiss: closeProcessModal, initialFocus: '#process-modal-close', returnFocus: '#process-indicator' });
}

function closeProcessModal() {
  const root = $('#process-modal-root');
  if (!root || root.classList.contains('hidden')) return;
  root.classList.add('hidden');
  root.setAttribute('aria-hidden', 'true');
  $('#process-indicator')?.setAttribute('aria-expanded', 'false');
  $('#process-indicator-wrap')?.classList.add('process-popover-closed');
  releaseDialog($('#process-modal'));
}

async function loadLiveProcesses() {
  try {
    const result = await api('/api/processes');
    state.processes = result.items || [];
    state.operationsProcessesAt = Date.now();
    renderProcesses();
    renderProcessIndicator();
    renderOverviewOperations();
    renderLiveStatus();
  } catch (error) {
    renderProcessIndicator();
    renderOverviewOperations();
    const message = `<div class="callout">Unable to load live process data: ${esc(error.message)}</div>`;
    if (state.currentView === 'processes') { const list = $('#processes-list'); if (list) list.innerHTML = message; }
    const modalList = $('#process-modal-list');
    if (modalList && !$('#process-modal-root')?.classList.contains('hidden')) modalList.innerHTML = message;
  }
}

function syncLiveProcessPolling() {
  if (liveProcessTimer) clearInterval(liveProcessTimer);
  liveProcessTimer = null;
}

function initializeProcessIndicator() {
  const actions = document.querySelector('.top-actions');
  if (actions && !$('#process-indicator')) {
    actions.insertAdjacentHTML('afterbegin', '<div class="process-indicator-wrap" id="process-indicator-wrap"><button type="button" class="process-indicator" id="process-indicator" aria-label="No running processes" aria-expanded="false" aria-controls="process-popover" title="No running processes"><span class="process-indicator-icon" aria-hidden="true">&#9673;</span><span class="process-indicator-count" id="process-indicator-count">0</span><span class="sr-only">Live processes</span></button><div class="process-popover" id="process-popover" role="region" aria-label="Live process summary"><div class="process-popover-head"><b>Live processes</b><span id="process-popover-count">No active processes</span></div><div id="process-popover-list"></div><button type="button" class="process-popover-action" id="process-popover-open">View process details</button></div></div>');
  }
  renderProcessIndicator();
  const indicatorWrap = $('#process-indicator-wrap');
  indicatorWrap?.addEventListener('pointerenter', () => indicatorWrap.classList.remove('process-popover-closed'));
  indicatorWrap?.addEventListener('focusout', () => requestAnimationFrame(() => {
    if (!indicatorWrap.contains(document.activeElement)) indicatorWrap.classList.remove('process-popover-closed');
  }));
  $('#process-indicator')?.addEventListener('click', openProcessModal);
  $('#process-modal-close')?.addEventListener('click', closeProcessModal);
  $('#process-popover-open')?.addEventListener('click', openProcessModal);
}

function renderUpdateIndicator() {
  const button = $('#update-indicator');
  if (!button) return;
  const info = state.update || {};
  const available = state.role === 'admin' && Boolean(info.updateAvailable);
  const label = available ? `Software update available: ${info.latestVersion || 'new version'}` : 'No software updates';
  button.classList.toggle('hidden', !available);
  button.setAttribute('aria-label', label);
  button.title = label;
  const badge = $('#update-indicator-badge');
  if (badge) badge.textContent = available ? '1' : '';
}

function initializeUpdateIndicator() {
  const actions = document.querySelector('.top-actions');
  if (actions && !$('#update-indicator')) {
    actions.insertAdjacentHTML('afterbegin', '<button type="button" class="update-indicator hidden" id="update-indicator" aria-label="No software updates" title="No software updates"><span class="update-indicator-icon" aria-hidden="true">↟</span><span class="update-indicator-badge" id="update-indicator-badge" aria-hidden="true"></span><span class="sr-only">Software update available</span></button>');
  }
  $('#update-indicator')?.addEventListener('click', () => setView('settings'));
  renderUpdateIndicator();
}

function syncUpdateCheckPolling() {
  if (updateCheckTimer) clearInterval(updateCheckTimer);
  updateCheckTimer = null;
}

async function loadRecovery() {
  try { state.recovery = await api('/api/recovery/dashboard'); state.recoveryConnections = state.role === 'admin' ? await api('/api/recovery/connections') : []; if (state.role === 'admin') state.recovery.fleet = await api('/api/recovery/fleet'); renderRecovery(); }
  catch (error) { const host = $('#recovery-policy'); if (host) host.innerHTML = `<div class="callout">Unable to load recovery assurance: ${esc(error.message)}</div>`; }
}
function recoveryDuration(seconds) { const value = Number(seconds); if (!Number.isFinite(value)) return '—'; if (value < 60) return `${value}s`; return `${Math.floor(value / 60)}m ${value % 60}s`; }
function renderRecovery() {
  const data = state.recovery || {};
  const summary = data.policy?.summary || {};
  const plans = Array.isArray(data.plans) ? data.plans : [];
  const tests = Array.isArray(data.tests) ? data.tests : [];
  const pitr = data.pitr?.items || [];
  const summaryHost = $('#recovery-summary');
  if (!$('#recovery-destinations-panel') && summaryHost) {
    summaryHost.insertAdjacentHTML('afterend', '<div class="panel admin-only-setting hidden" id="recovery-destinations-panel"><div class="panel-head"><div><span class="kicker">ISOLATED DESTINATIONS</span><h3>Recovery test servers</h3></div><button type="button" class="primary" id="new-recovery-connection">+ Add recovery server</button></div><p class="hint">Configure a dedicated database server for restore tests. These encrypted credentials are not shown in Databases or Schedules.</p><div id="recovery-connections-list" class="recovery-connections-list"></div></div>');
    $('#new-recovery-connection')?.addEventListener('click', () => openRecoveryConnectionModal());
  }
  if (summaryHost) summaryHost.innerHTML = `<article class="metric"><span class="metric-label">Recovery plans</span><strong>${plans.length}</strong><small>Scheduled restore rehearsals</small></article><article class="metric ${summary.high || summary.critical ? 'metric-warning' : ''}"><span class="metric-label">Needs attention</span><strong>${Number(summary.critical || 0) + Number(summary.high || 0) + Number(summary.medium || 0)}</strong><small>${Number(summary.ready || 0)} policies ready</small></article><article class="metric"><span class="metric-label">Passed tests</span><strong>${tests.filter(item => item.status === 'passed').length}</strong><small>Evidence recorded locally</small></article><article class="metric ${pitr.some(item => item.status === 'ready') ? 'accent' : ''}"><span class="metric-label">PITR readiness</span><strong>${pitr.filter(item => item.status === 'ready').length}/${pitr.length || 0}</strong><small>Sources with a verified continuous chain</small></article>`;
  const policyHost = $('#recovery-policy');
  if (policyHost) policyHost.innerHTML = (data.policy?.items || []).length ? data.policy.items.map(item => { const meta = item.metadata || {}; const databases = Array.isArray(meta.databases) ? meta.databases.join(', ') : ''; return `<article class="recovery-policy-item risk-${esc(item.risk)}"><div><b>${esc(item.jobName)}${item.connectionName ? ` · ${esc(item.connectionName)}` : ''}</b><small>${esc(item.storageName || 'No storage target')} · ${item.latestBackupAt ? `Last success ${esc(fmtDate(item.latestBackupAt))}` : 'No successful backup yet'}</small>${meta.runId ? `<small>Run ${esc(meta.runId)} · ${esc(meta.databaseScope || 'scope unknown')} · ${esc(meta.backupLayout || 'layout unknown')} · ${esc(meta.compression || 'compression unknown')}${meta.backupEncryption ? ` · ${esc(meta.backupEncryption)}` : ''}</small>${databases ? `<small>Databases: ${esc(databases)}</small>` : ''}` : ''}</div><span class="tag">${esc(item.risk)}</span><div class="recovery-findings">${item.findings.length ? item.findings.map(finding => `<div><b>${esc(finding.title)}</b><span>${esc(finding.detail)}</span></div>`).join('') : '<span class="success-text">No policy findings</span>'}</div></article>`; }).join('') : '<div class="empty">No schedules are configured yet.</div>';
  const pitrHost = $('#recovery-pitr');
  if (pitrHost) pitrHost.innerHTML = pitr.length ? pitr.map(item => { const latestRehearsal = (data.pitr?.rehearsals || []).find(run => run.connectionId === item.connectionId); const adminActions = state.role === 'admin' && ['mysql', 'mariadb'].includes(item.engine) ? `<div class="recovery-item-actions"><button type="button" class="small-button" data-action="openPitrConfigurationModal" data-arg="${esc(item.connectionId)}">${item.enabled ? 'Configure scheduled capture' : 'Enable scheduled capture'}</button><button type="button" class="small-button" data-action="openPitrCaptureModal" data-arg="${esc(item.connectionId)}" data-arg2="${esc(item.name)}">Manual capture</button>${item.status === 'ready' && item.baselineRunId ? `<button type="button" class="small-button" data-action="openPitrRehearsalModal" data-arg="${esc(item.connectionId)}">Run PITR rehearsal</button>` : ''}</div>` : ''; const rehearsal = latestRehearsal ? `<small>Latest rehearsal: ${esc(latestRehearsal.status)} · ${esc(latestRehearsal.stage || '')}${latestRehearsal.progress < 100 ? ` · ${Number(latestRehearsal.progress)}%` : ''}</small>${latestRehearsal.errorMessage ? `<small class="danger-text">${esc(latestRehearsal.errorMessage)}</small>` : ''}` : ''; return `<article class="recovery-pitr-item"><div class="recovery-item-heading"><div><b>${esc(item.name)}</b><small>${esc(item.engine || '')} · ${Number(item.artifactCount || 0)} captured artifact(s)${item.baseJobName ? ` · Baseline: ${esc(item.baseJobName)}` : ''}</small></div><span class="tag ${item.status === 'ready' ? 'tag-success' : item.status === 'gap' || item.status === 'error' ? 'tag-danger' : ''}">${esc(item.status || 'unknown')}</span></div><p>${esc(item.message || 'Not checked')}</p>${item.latestLog ? `<small>Binlog range: ${esc(item.earliestLog || '—')} → ${esc(item.latestLog)}</small>` : ''}${item.lastCaptureAt ? `<small>Last capture: ${esc(fmtDate(item.lastCaptureAt))}</small>` : ''}${item.baselineCoordinateAt ? `<small>Baseline coordinate: ${esc(item.baselineLogFile || '')} · ${esc(fmtDate(item.baselineCoordinateAt))}</small>` : ''}${rehearsal}${adminActions}</article>`; }).join('') : '<div class="empty">Add a database connection to inspect point-in-time recovery.</div>';
  const planHost = $('#recovery-plans');
  if (planHost) planHost.innerHTML = plans.length ? plans.map(plan => `<article class="recovery-plan-item"><div class="recovery-item-heading"><div><b>${esc(plan.name)}</b><small>${esc(plan.jobName)} → ${esc(plan.destinationName)} · ${esc(plan.cronExpression)} ${esc(plan.timezone)}</small></div><span class="tag ${plan.lastStatus === 'passed' ? 'tag-success' : plan.lastStatus === 'failed' ? 'tag-danger' : ''}">${esc(plan.lastStatus || 'not tested')}</span></div><p>${esc(plan.lastMessage || 'No restore evidence has been recorded yet.')}</p><div class="recovery-item-actions"><button type="button" class="small-button" data-action="runRecoveryTest" data-arg="${esc(plan.id)}">Run test</button><button type="button" class="small-button danger-text" data-action="deleteRecoveryPlan" data-arg="${esc(plan.id)}">Delete</button></div></article>`).join('') : '<div class="empty">No restore plans yet. Add one to prove a backup can be recovered.</div>';
  const testHost = $('#recovery-tests');
  if (testHost) testHost.innerHTML = tests.length ? tests.slice(0, 20).map(test => `<article class="recovery-test-item"><div><b>${esc(test.planName || 'Recovery test')}</b><small>${esc(test.filename || 'Backup artifact unavailable')} · ${esc(fmtDate(test.startedAt))}</small></div><span class="tag ${test.status === 'passed' ? 'tag-success' : test.status === 'failed' ? 'tag-danger' : ''}">${esc(test.status)}</span><div><small>RPO ${recoveryDuration(test.rpoSeconds)} · RTO ${recoveryDuration(test.rtoSeconds)}</small>${test.errorMessage ? `<p class="danger-text">${esc(test.errorMessage)}</p>` : ''}</div></article>`).join('') : '<div class="empty">No recovery-test evidence yet.</div>';
  const runbookHost = $('#recovery-runbooks');
  if (runbookHost) runbookHost.innerHTML = (data.runbooks || []).map(book => `<details class="recovery-runbook"><summary><b>${esc(book.title)}</b></summary><ol>${(book.steps || []).map(step => `<li>${esc(step)}</li>`).join('')}</ol></details>`).join('');
  const fleetHost = $('#recovery-fleet-list');
  if (fleetHost) fleetHost.innerHTML = (data.fleet || []).length ? data.fleet.map(server => `<article class="recovery-fleet-item"><div><b>${esc(server.name)}</b><small>${esc(server.installationId)} · ${esc(server.lastSeenAt ? fmtDate(server.lastSeenAt) : 'Never seen')}</small></div><span class="tag ${server.status === 'active' ? 'tag-success' : 'tag-danger'}">${esc(server.status)}</span>${server.status === 'active' ? `<button type="button" class="small-button danger-text" data-action="revokeFleetServer" data-arg="${esc(server.id)}">Revoke</button>` : ''}</article>`).join('') : '<div class="empty">No installations enrolled.</div>';
  const recoveryConnectionsHost = $('#recovery-connections-list');
  if (recoveryConnectionsHost) recoveryConnectionsHost.innerHTML = state.role === 'admin' && state.recoveryConnections.length ? state.recoveryConnections.map(connection => `<article class="recovery-connection-item"><div><b>${esc(connection.name)}</b><small>${esc(connection.engine)} · ${esc(connection.host)}:${esc(connection.port)} · ${esc(connection.username)}${connection.ssl ? ' · TLS' : ''}</small></div><div class="recovery-item-actions"><button type="button" class="small-button" data-action="openRecoveryConnectionModal" data-arg="${esc(connection.id)}">Edit</button><button type="button" class="small-button danger-text" data-action="deleteRecoveryConnection" data-arg="${esc(connection.id)}">Delete</button></div></article>`).join('') : '<div class="empty">Add a dedicated database server to run isolated restore tests. It will stay hidden from Databases and Schedules.</div>';
}
function closeRecoveryModal() { const modal = $('#recovery-plan-modal'); modal?.remove(); releaseDialog(modal); }
function closeRecoveryConnectionModal() { const modal = $('#recovery-connection-modal'); modal?.remove(); releaseDialog(modal); }
function openRecoveryConnectionModal(id = '') {
  if (state.role !== 'admin') return toast('Only administrators can manage recovery servers', true);
  if ($('#recovery-connection-modal')) return;
  const existing = state.recoveryConnections.find(connection => connection.id === id) || {};
  const root = $('#modal-root'); if (!root) return;
  root.insertAdjacentHTML('beforeend', `<section id="recovery-connection-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="recovery-connection-modal-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close recovery server dialog" data-action="dismissDialog">×</button><span class="kicker">ISOLATED DESTINATION</span><h3 id="recovery-connection-modal-title">${id ? 'Edit recovery test server' : 'Add recovery test server'}</h3><p class="hint">Use a separate database host for restore rehearsals. VaultBack encrypts this password and never returns it to the browser.</p><div class="form-grid"><div class="field full"><label for="recovery-connection-name">Display name</label><input id="recovery-connection-name" value="${esc(existing.name || '')}" placeholder="Disaster recovery MySQL" autocomplete="off" /></div><div class="field"><label for="recovery-connection-engine">Engine</label><select id="recovery-connection-engine"><option value="mysql" ${existing.engine === 'mysql' || !existing.engine ? 'selected' : ''}>MySQL</option><option value="mariadb" ${existing.engine === 'mariadb' ? 'selected' : ''}>MariaDB</option></select></div><div class="field"><label for="recovery-connection-host">Host</label><input id="recovery-connection-host" value="${esc(existing.host || '')}" placeholder="10.0.20.15" autocomplete="off" /></div><div class="field"><label for="recovery-connection-port">Port</label><input id="recovery-connection-port" type="number" min="1" max="65535" value="${esc(existing.port || 3306)}" /></div><div class="field"><label for="recovery-connection-username">Username</label><input id="recovery-connection-username" value="${esc(existing.username || '')}" autocomplete="username" /></div><div class="field full"><label for="recovery-connection-password">Password <span class="optional">Optional</span></label><input id="recovery-connection-password" type="password" autocomplete="new-password" placeholder="${id ? 'Leave blank to keep current password' : 'Leave blank for passwordless login'}" /></div><div class="field full"><label class="checkbox-label"><input id="recovery-connection-ssl" type="checkbox" ${existing.ssl ? 'checked' : ''} /> Use TLS</label></div></div><div id="recovery-connection-status" class="callout hidden" aria-live="polite"></div><div class="form-actions"><button type="button" class="secondary" data-action="dismissDialog">Cancel</button><button type="button" class="secondary" id="test-recovery-connection">Test connection</button><button type="button" class="primary" id="save-recovery-connection">Save server</button></div></form></section>`);
  openDialog($('#recovery-connection-modal'), { onDismiss: closeRecoveryConnectionModal, guardUnsaved: true });
  const formBody = () => ({ id: id || undefined, name: $('#recovery-connection-name').value.trim(), engine: $('#recovery-connection-engine').value, host: $('#recovery-connection-host').value.trim(), port: Number($('#recovery-connection-port').value || 3306), username: $('#recovery-connection-username').value.trim(), password: $('#recovery-connection-password').value, ssl: $('#recovery-connection-ssl').checked });
  const showStatus = (message, danger = false) => { const status = $('#recovery-connection-status'); if (status) { status.textContent = message; status.classList.remove('hidden'); status.classList.toggle('danger-callout', danger); } };
  $('#test-recovery-connection').onclick = async () => { try { await withButtonBusy($('#test-recovery-connection'), async () => { const result = await api('/api/recovery/connections/test', { method: 'POST', body: JSON.stringify(formBody()) }); if (!result.ok) throw new Error(result.message || 'Database connection failed'); showStatus(result.message || 'Database connection successful'); toast('Recovery server connection successful'); }, 'Testing…'); } catch (error) { showStatus(error.message, true); toast(error.message, true); } };
  $('#save-recovery-connection').onclick = async () => { try { await withButtonBusy($('#save-recovery-connection'), async () => { const body = formBody(); if (!body.name || !body.host || !body.username) throw new Error('Name, host, and username are required'); await api('/api/recovery/connections', { method: 'POST', body: JSON.stringify(body) }); closeRecoveryConnectionModal(); await loadRecovery(); toast('Recovery test server saved'); }, 'Saving…'); } catch (error) { showStatus(error.message, true); toast(error.message, true); } };
}
async function deleteRecoveryConnection(id) { if (!await appDialog({ title: 'Delete recovery test server?', message: 'This server can be deleted only when no recovery plan uses it. Backup files and normal database connections are not affected.', confirmText: 'Delete server', cancelText: 'Cancel', danger: true })) return; try { await api(`/api/recovery/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast('Recovery test server deleted'); await loadRecovery(); } catch (error) { toast(error.message, true); } }
function openRecoveryPlanModal() {
  if (state.role !== 'admin') return toast('Only administrators can create recovery plans', true);
  const root = $('#modal-root'); if (!root) return;
  if (!state.jobs.length) {
    // A restore test plan rehearses a schedule's latest backup, so say so before showing an empty form.
    root.insertAdjacentHTML('beforeend', `<section id="recovery-plan-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="recovery-plan-modal-title" aria-describedby="recovery-plan-prerequisite"><div class="form-shell"><button type="button" class="modal-close" aria-label="Close recovery plan dialog" data-action="closeRecoveryModal">×</button><span class="kicker">RESTORE REHEARSAL</span><h3 id="recovery-plan-modal-title">Create a backup schedule first</h3><p class="callout" id="recovery-plan-prerequisite">A restore test plan rehearses the latest successful backup of a backup schedule. There are no backup schedules yet, so there is nothing to test.</p><div class="form-actions"><button type="button" class="secondary" data-action="closeRecoveryModal">Close</button><button type="button" class="primary" data-action="closeRecoveryModalAndView" data-arg="jobs">Open Schedules</button></div></div></section>`);
    openDialog($('#recovery-plan-modal'), { onDismiss: closeRecoveryModal, initialFocus: '[data-action="closeRecoveryModalAndView"]' });
    return;
  }
  const jobs = state.jobs.map(job => `<option value="${esc(job.id)}">${esc(job.name)}</option>`).join('');
  if (!state.recoveryConnections.length) return toast('Add a dedicated recovery server before creating a restore test', true);
  const connections = state.recoveryConnections.map(connection => `<option value="${esc(connection.id)}">${esc(connection.name)} · ${esc(connection.host)}</option>`).join('');
  root.insertAdjacentHTML('beforeend', `<section id="recovery-plan-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="recovery-plan-modal-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close recovery plan dialog" data-action="dismissDialog">×</button><span class="kicker">RESTORE REHEARSAL</span><h3 id="recovery-plan-modal-title">Add restore test plan</h3><p class="hint">VaultBack will use the latest successful backup, restore it into a generated disposable database, verify it, and remove that database.</p><div class="form-grid"><div class="field full"><label for="recovery-plan-name">Plan name</label><input id="recovery-plan-name" placeholder="Weekly production restore test" /></div><div class="field"><label for="recovery-plan-job">Backup schedule</label><select id="recovery-plan-job">${jobs}</select></div><div class="field"><label for="recovery-plan-connection">Recovery test server</label><select id="recovery-plan-connection">${connections}</select></div><div class="field"><label for="recovery-plan-cron">Test schedule</label><input id="recovery-plan-cron" value="0 4 * * 0" /></div><div class="field"><label for="recovery-plan-timezone">Timezone</label><input id="recovery-plan-timezone" value="UTC" /></div><div class="field full"><label for="recovery-plan-prefix">Temporary database prefix</label><input id="recovery-plan-prefix" value="vaultback_recovery_test" maxlength="40" /></div></div><div class="form-actions"><button type="button" class="secondary" data-action="dismissDialog">Cancel</button><button type="button" class="primary" id="save-recovery-plan">Save plan</button></div></form></section>`);
  openDialog($('#recovery-plan-modal'), { onDismiss: closeRecoveryModal, guardUnsaved: true });
  $('#save-recovery-plan').onclick = async () => { const button = $('#save-recovery-plan'); try { await withButtonBusy(button, async () => { await api('/api/recovery/plans', { method: 'POST', body: JSON.stringify({ name: $('#recovery-plan-name').value.trim(), jobId: $('#recovery-plan-job').value, recoveryConnectionId: $('#recovery-plan-connection').value, cronExpression: $('#recovery-plan-cron').value.trim(), timezone: $('#recovery-plan-timezone').value.trim(), testDatabasePrefix: $('#recovery-plan-prefix').value.trim(), enabled: true }) }); closeRecoveryModal(); await loadRecovery(); toast('Recovery plan saved'); }, 'Saving…'); } catch (error) { toast(error.message, true); } };
}
async function runRecoveryTest(id, button = null) { try { await withButtonBusy(button, () => api(`/api/recovery/plans/${encodeURIComponent(id)}/run`, { method: 'POST' }), 'Testing…'); toast('Recovery test completed; evidence updated'); await loadRecovery(); } catch (error) { toast(error.message, true); await loadRecovery(); } }
function closePitrCaptureModal() { const modal = $('#pitr-capture-modal'); modal?.remove(); releaseDialog(modal); }
function openPitrCaptureModal(connectionId, connectionName) { const targets = state.storage.filter(target => ['local', 'ftp', 'webdav', 'google-drive', 'onedrive', 's3'].includes(target.type)); if (!targets.length) return toast('Add a storage target before capturing binary logs', true); const root = $('#modal-root'); root.insertAdjacentHTML('beforeend', `<section id="pitr-capture-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="pitr-capture-modal-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close PITR capture dialog" data-action="dismissDialog">×</button><span class="kicker">PITR CAPTURE</span><h3 id="pitr-capture-modal-title">Capture binary logs</h3><p class="hint">Capture the currently available raw binlog files for <b>${esc(connectionName)}</b>. This uploads evidence only; it does not restore or apply logs.</p><div class="field full"><label for="pitr-storage-target">Storage target</label><select id="pitr-storage-target">${targets.map(target => `<option value="${esc(target.id)}">${esc(target.name)} · ${esc(target.type)}${target.type === 's3' && target.config?.objectLockRequired ? ' · Object Lock' : ''}</option>`).join('')}</select></div><div class="callout">Use an S3 Object Lock target for tamper-resistant retention. Other providers can store the files, but VaultBack cannot claim provider-enforced immutability for them.</div><div class="form-actions"><button type="button" class="secondary" data-action="dismissDialog">Cancel</button><button type="button" class="primary" id="capture-pitr">Capture and upload</button></div></form></section>`); openDialog($('#pitr-capture-modal'), { onDismiss: closePitrCaptureModal, guardUnsaved: true }); $('#capture-pitr').onclick = async () => { try { await withButtonBusy($('#capture-pitr'), () => api('/api/recovery/pitr/capture', { method: 'POST', body: JSON.stringify({ connectionId, storageTargetId: $('#pitr-storage-target').value }) }), 'Capturing…'); closePitrCaptureModal(); toast('Raw binary logs captured and uploaded'); await loadRecovery(); } catch (error) { toast(error.message, true); } }; }
function closePitrConfigurationModal() { const modal = $('#pitr-config-modal'); modal?.remove(); releaseDialog(modal); }
function openPitrConfigurationModal(connectionId) {
  const item = (state.recovery?.pitr?.items || []).find(source => source.connectionId === connectionId);
  const jobs = state.jobs.filter(job => (job.databaseConnectionIds || [job.databaseConnectionId]).includes(connectionId) && job.databaseScope === 'all' && job.backupLayout === 'single' && job.backupObjects?.views !== false && job.backupObjects?.routines !== false && job.backupObjects?.triggers !== false && job.backupObjects?.events !== false);
  const targets = state.storage.filter(target => ['local', 'ftp', 'webdav', 'google-drive', 'onedrive', 's3'].includes(target.type));
  if (!item) return toast('PITR source is no longer available', true);
  if (!jobs.length) return toast('Create an enabled all-database, single-layout backup schedule with all database objects before configuring PITR', true);
  if (!targets.length) return toast('Add a storage target before configuring PITR', true);
  $('#modal-root').insertAdjacentHTML('beforeend', `<section id="pitr-config-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="pitr-config-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close PITR configuration" data-action="dismissDialog">×</button><span class="kicker">SCHEDULED PITR</span><h3 id="pitr-config-title">Configure ${esc(item.name)}</h3><p class="hint">PITR starts after a new successful full user-database baseline records its engine-specific binlog coordinate. Binary logging alone does not prove a usable recovery chain.</p><div class="field full"><label for="pitr-backup-job">Baseline schedule</label><select id="pitr-backup-job">${jobs.map(job => `<option value="${esc(job.id)}" ${job.id === item.baseJobId ? 'selected' : ''}>${esc(job.name)}</option>`).join('')}</select></div><div class="field full"><label for="pitr-config-storage">Binlog storage target</label><select id="pitr-config-storage">${targets.map(target => `<option value="${esc(target.id)}" ${target.id === item.storageTargetId ? 'selected' : ''}>${esc(target.name)} · ${esc(target.type)}</option>`).join('')}</select></div><div class="field"><label for="pitr-capture-interval">Capture every (minutes)</label><input id="pitr-capture-interval" type="number" min="1" max="1440" value="${Number(item.captureIntervalMinutes || 15)}" required /></div><label class="toggle-row"><input id="pitr-capture-enabled" type="checkbox" ${item.enabled ? 'checked' : ''} /><span>Enable scheduled capture</span></label><div class="callout">Keep the capture interval shorter than source binlog retention. VaultBack retains captured logs without automatic pruning so a retained baseline is not silently detached from its logs; storage use will grow until an administrator removes old artifacts.</div><div class="form-actions"><button type="button" class="secondary" data-action="dismissDialog">Cancel</button><button type="button" class="primary" id="save-pitr-config">Save configuration</button></div></form></section>`);
  openDialog($('#pitr-config-modal'), { onDismiss: closePitrConfigurationModal, guardUnsaved: true });
  $('#pitr-capture-enabled').checked = item.enabled !== false;
  $('#save-pitr-config').onclick = async () => {
    const interval = Number($('#pitr-capture-interval').value);
    if (!Number.isInteger(interval) || interval < 1 || interval > 1440) return toast('Capture interval must be between 1 and 1440 minutes', true);
    try { await withButtonBusy($('#save-pitr-config'), () => api('/api/recovery/pitr/config', { method: 'POST', body: JSON.stringify({ connectionId, backupJobId: $('#pitr-backup-job').value, storageTargetId: $('#pitr-config-storage').value, captureIntervalMinutes: interval, enabled: $('#pitr-capture-enabled').checked }) }), 'Saving…'); closePitrConfigurationModal(); toast('Scheduled PITR configuration saved'); await loadRecovery(); } catch (error) { toast(error.message, true); }
  };
}
function closePitrRehearsalModal() { const modal = $('#pitr-rehearsal-modal'); modal?.remove(); releaseDialog(modal); }
function utcToLocalInput(value) { const date = new Date(value); if (!Number.isFinite(date.getTime())) return ''; return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16); }
function openPitrRehearsalModal(connectionId) {
  const item = (state.recovery?.pitr?.items || []).find(source => source.connectionId === connectionId);
  const destinations = state.recoveryConnections.filter(connection => connection.engine === item?.engine);
  if (!item?.baselineRunId || item.status !== 'ready') return toast('A current baseline and verified continuous log chain are required', true);
  if (!destinations.length) return toast('Add and test a dedicated recovery-only connection for this database engine first', true);
  const minTime = utcToLocalInput(item.baselineCoordinateAt);
  const maxTime = utcToLocalInput(item.lastContinuousAt);
  const defaultTime = maxTime || utcToLocalInput(new Date().toISOString());
  $('#modal-root').insertAdjacentHTML('beforeend', `<section id="pitr-rehearsal-modal" class="form-panel recovery-modal" role="dialog" aria-modal="true" aria-labelledby="pitr-rehearsal-title"><form class="form-shell" data-no-submit><button type="button" class="modal-close" aria-label="Close PITR rehearsal" data-action="closePitrRehearsalModal">×</button><span class="kicker">POINT-IN-TIME RESTORE</span><h3 id="pitr-rehearsal-title">Rehearse ${esc(item.name)}</h3><p class="hint">The selected baseline is ${esc(item.baselineLogFile || '')}. Replay runs only into randomly named scratch databases on the dedicated recovery server, then verifies and removes them.</p><div class="field full"><label for="pitr-recovery-connection">Recovery-only connection</label><select id="pitr-recovery-connection">${destinations.map(connection => `<option value="${esc(connection.id)}">${esc(connection.name)} · ${esc(connection.host)}</option>`).join('')}</select></div><div class="field full"><label for="pitr-target-time">Recovery time (your local time)</label><input id="pitr-target-time" type="datetime-local" min="${esc(minTime)}" max="${esc(maxTime)}" value="${esc(defaultTime)}" required /></div><div class="callout">Available range: ${esc(fmtDate(item.baselineCoordinateAt))} to ${esc(fmtDate(item.lastContinuousAt))} (your local time). Explicitly qualified SQL that cannot be safely mapped is rejected; a successful capability check alone is not a recovery guarantee.</div><div class="form-actions"><button type="button" class="secondary" data-action="closePitrRehearsalModal">Cancel</button><button type="button" class="primary" id="start-pitr-rehearsal">Start rehearsal</button></div></form></section>`);
  openDialog($('#pitr-rehearsal-modal'), { onDismiss: closePitrRehearsalModal });
  $('#start-pitr-rehearsal').onclick = async () => {
    const localValue = $('#pitr-target-time').value;
    const targetDate = new Date(localValue);
    if (!localValue || !Number.isFinite(targetDate.getTime())) return toast('Choose a valid recovery time', true);
    try { const result = await withButtonBusy($('#start-pitr-rehearsal'), () => api('/api/recovery/pitr/rehearsals', { method: 'POST', body: JSON.stringify({ connectionId, backupRunId: item.baselineRunId, recoveryConnectionId: $('#pitr-recovery-connection').value, targetTime: targetDate.toISOString() }) }), 'Starting…'); closePitrRehearsalModal(); toast(`PITR rehearsal started (${result.id})`); await loadRecovery(); } catch (error) { toast(error.message, true); }
  };
}
async function deleteRecoveryPlan(id) { if (!await appDialog({ title: 'Delete recovery plan?', message: 'Existing evidence will also be removed. Backup files and database data are not deleted.', confirmText: 'Delete plan', cancelText: 'Cancel', danger: true })) return; try { await api(`/api/recovery/plans/${encodeURIComponent(id)}`, { method: 'DELETE' }); toast('Recovery plan deleted'); await loadRecovery(); } catch (error) { toast(error.message, true); } }
async function enrollFleetServer() { try { await withButtonBusy($('#enroll-fleet'), async () => { await api('/api/recovery/fleet/enroll', { method: 'POST', body: JSON.stringify({ name: $('#fleet-name').value.trim(), installationId: $('#fleet-installation').value.trim(), token: $('#fleet-token').value }) }); $('#fleet-name').value = ''; $('#fleet-installation').value = ''; $('#fleet-token').value = ''; toast('Server enrolled'); await loadRecovery(); }, 'Enrolling…'); } catch (error) { toast(error.message, true); } }
async function revokeFleetServer(id) { if (!await appDialog({ title: 'Revoke this server?', message: 'The installation will no longer be treated as active in the fleet registry.', confirmText: 'Revoke server', cancelText: 'Cancel', danger: true })) return; try { await api(`/api/recovery/fleet/${encodeURIComponent(id)}/revoke`, { method: 'POST' }); toast('Server revoked'); await loadRecovery(); } catch (error) { toast(error.message, true); } }

async function loadAll() {
  await Promise.all(['connections', 'storage', 'jobs', 'runs'].map(loadCollection).concat(loadBackupActivity(), loadRecovery(), loadReferenceData(), loadDashboardRuns()));
  const executionLoads = [];
  if (state.currentView === 'dashboard') executionLoads.push(loadActiveExecutions());
  if (state.currentView === 'runs') executionLoads.push(loadExecutions(), loadProtection());
  await Promise.all(executionLoads);
  try { state.storageHealth = await api('/api/storage/health'); } catch { state.storageHealth = []; }
  if (state.role !== 'admin') state.users = [];
  updateRoleUi();
  syncUpdateCheckPolling();
  if (state.currentView === 'sessions' && state.role !== 'admin') { window.history.replaceState({}, '', '/'); setView('not-found', { history: false }); return; }
  renderDashboard();
  if (state.currentView === 'connections') renderConnections();
  if (state.currentView === 'storage') renderStorage();
  if (state.currentView === 'jobs') renderJobs();
  if (state.currentView === 'runs') renderRuns();
  if (state.currentView === 'recovery') renderRecovery();
  if (state.currentView === 'settings') renderSettings();
  if (state.currentView === 'sessions' && state.role === 'admin') await loadSessions();
  renderProcesses();
  await loadLiveProcesses();
  syncLiveProcessPolling();
  connectRealtime();
}

initializeProcessIndicator();
initializeUpdateIndicator();

if ($('#logout')) $('#logout').onclick = async () => {
  const confirmed = await appDialog({
    title: 'Sign out of VaultBack?',
    message: 'Your current session will end on this device. You can sign in again at any time.',
    confirmText: 'Sign out',
    cancelText: 'Stay signed in',
    danger: true
  });
  if (!confirmed) return;
  try {
    await api('/api/auth/logout', { method: 'POST' });
    location.reload();
  } catch (e) {
    toast(e.message, true);
  }
};

// User management policy: the first account is immutable, administrator
// accounts are peer-protected, and only lower-role accounts can be managed.
function ensureRestartPanel() {
  const restartBlock = $('#view-sessions .session-restart-block');
  const settingsView = $('#view-settings');
  if (!restartBlock || !settingsView) return;
  let panel = $('#restart-panel');
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'restart-panel';
    panel.className = 'panel settings-restart-panel admin-only-setting hidden';
    panel.appendChild(restartBlock);
    settingsView.insertBefore(panel, settingsView.querySelector('.admin-panel'));
  }
}

ensureRestartPanel();

function ensureEscalationPanel() {
  const settingsView = $('#view-settings');
  if (!settingsView || $('#notification-escalation-panel')) return;
  const panel = document.createElement('div');
  panel.id = 'notification-escalation-panel';
  panel.className = 'panel admin-only-setting';
  panel.innerHTML = '<div class="panel-head"><div><span class="kicker">ALERT POLICY</span><h3>Escalation events</h3></div></div><p class="hint">Choose which recovery, missed-start, long-running, stale-backup and storage-health events are delivered through the configured notification provider.</p><div class="settings-checks"><label><input id="notify-recovered" type="checkbox" /> Recovered backups</label><label><input id="notify-missed" type="checkbox" /> Missed starts</label><label><input id="notify-long-running" type="checkbox" /> Long-running backups</label><label><input id="notify-stale" type="checkbox" /> Stale backups</label><label><input id="notify-storage" type="checkbox" /> Storage failures</label></div>';
  settingsView.insertBefore(panel, settingsView.querySelector('.admin-panel'));
}

function ensureAuditPanel() {
  const settingsView = $('#view-settings');
  if (!settingsView || $('#audit-panel')) return;
  const panel = document.createElement('div');
  panel.id = 'audit-panel';
  panel.className = 'panel admin-only-setting';
  panel.innerHTML = '<div class="panel-head audit-panel-head"><div><span class="kicker">ACCOUNTABILITY</span><h3>Audit log</h3></div><div class="audit-panel-actions"><span id="audit-count-badge" class="tag">Loading</span><button type="button" class="secondary" id="refresh-audit">Refresh</button></div></div><p class="hint">A chronological record of sign-ins, changes, restores, deletions and downloads, with actor, IP address and outcome. Passwords, tokens, and encrypted secret values are never stored here. Each event is linked to the previous one with an HMAC, so the server can show whether the log was changed.</p><div id="audit-integrity" class="callout audit-integrity" role="status">Checking the audit chain…</div><div class="audit-summary"><div class="audit-summary-item"><span>Events recorded</span><strong id="audit-total">—</strong></div><div class="audit-summary-item"><span>Visible on this page</span><strong id="audit-visible">—</strong></div><div class="audit-summary-item audit-summary-note"><span>Retention</span><strong>Never pruned</strong></div></div><form id="audit-export-form" class="audit-export" novalidate><div class="field"><label for="audit-export-from">From</label><input id="audit-export-from" type="date" /></div><div class="field"><label for="audit-export-to">To</label><input id="audit-export-to" type="date" /></div><div class="form-actions"><button type="button" class="secondary" data-audit-export="csv">Export CSV</button><button type="button" class="secondary" data-audit-export="json">Export JSON</button></div></form><div id="audit-list" class="audit-list" role="list" aria-live="polite"><div class="empty">Loading audit events…</div></div><div id="audit-pagination"></div>';
  panel.querySelector('#refresh-audit')?.addEventListener('click', () => { auditLoaded = false; void loadAudit(); });
  panel.querySelector('#audit-export-form')?.addEventListener('click', event => {
    const button = event.target instanceof Element ? event.target.closest('[data-audit-export]') : null;
    if (button) void exportAudit(button.dataset.auditExport, button);
  });
  settingsView.appendChild(panel);
}

function auditTone(action) {
  const value = String(action || '').toLowerCase();
  if (/fail|denied|delete|revoke|logout/.test(value)) return 'danger';
  if (/login|setup|create|update|save|export|import/.test(value)) return 'positive';
  return 'neutral';
}

function auditMetadataMarkup(metadata) {
  const entries = metadata && typeof metadata === 'object' ? Object.entries(metadata) : [];
  if (!entries.length) return '<span class="audit-no-details">No additional details</span>';
  const display = value => { let text = ''; try { text = typeof value === 'string' ? value : JSON.stringify(value); } catch { text = String(value); } return String(text ?? '—'); };
  const field = ([key, value]) => `<div><dt>${esc(key)}</dt><dd title="${esc(display(value))}">${esc(display(value))}</dd></div>`;
  const visible = entries.slice(0, 6).map(field).join('');
  // Every field stays reachable: extra fields and long values open in full, wrapped, inside the disclosure.
  const truncated = entries.slice(0, 6).some(([, value]) => display(value).length > 48);
  const extra = entries.length - 6;
  const label = extra > 0 ? `+${extra} more field${extra === 1 ? '' : 's'}` : 'Show full values';
  const more = extra > 0 || truncated ? `<details class="audit-more-details"><summary>${esc(label)}</summary><dl class="audit-details audit-details-full">${entries.map(field).join('')}</dl></details>` : '';
  return `<dl class="audit-details">${visible}</dl>${more}`;
}

function auditEventMarkup(item) {
  const tone = auditTone(item.action);
  const glyph = tone === 'danger' ? '!' : tone === 'positive' ? '✓' : '•';
  const actor = item.username || 'system';
  const timestamp = item.createdAt || '';
  const failed = item.outcome === 'failure';
  const kind = item.sequence ? `Event #${item.sequence}` : 'Before the chain started';
  const facts = `${item.ip ? `<span>IP</span><b>${esc(item.ip)}</b>` : ''}${item.outcome ? `<span>Outcome</span><b class="audit-outcome${failed ? ' failed' : ''}">${failed ? 'Failed' : 'Succeeded'}</b>` : ''}`;
  return `<article class="audit-row ${failed ? 'danger' : tone}" role="listitem"><div class="audit-event-marker" aria-hidden="true">${failed ? '!' : glyph}</div><div class="audit-row-body"><div class="audit-row-header"><div class="audit-action-wrap"><b>${esc(item.action || 'Administrative event')}</b><span class="audit-kind">${esc(kind)}</span></div><time datetime="${esc(timestamp)}">${esc(fmtDate(timestamp))}</time></div><div class="audit-actor"><span>Actor</span><b>${esc(actor)}</b>${facts}</div><div class="audit-metadata">${auditMetadataMarkup(item.metadata || {})}</div></div></article>`;
}

async function loadAudit() {
  let errorMessage = '';
  void loadAuditIntegrity();
  try { state.audit = await api(`/api/settings/audit?page=${state.audit.page}&pageSize=${state.audit.pageSize}`); auditLoaded = true; }
  catch (error) {
    auditLoaded = false;
    errorMessage = String(error?.message || 'Request failed');
    state.audit = { items: [], total: 0, page: 1, pageSize: 25, pageCount: 1 };
  }
  const list = $('#audit-list');
  if (!list) return;
  const badge = $('#audit-count-badge');
  if (errorMessage) {
    $('#audit-total')?.replaceChildren(document.createTextNode('—'));
    $('#audit-visible')?.replaceChildren(document.createTextNode('—'));
    if (badge) badge.textContent = 'Unavailable';
    list.innerHTML = `<div class="empty audit-empty" role="alert">Could not load the audit log: ${esc(errorMessage)}. Select Refresh to try again.</div>`;
    $('#audit-pagination')?.replaceChildren();
    return;
  }
  const total = Number(state.audit.total || 0);
  const visible = state.audit.items.length;
  $('#audit-total')?.replaceChildren(document.createTextNode(String(total)));
  $('#audit-visible')?.replaceChildren(document.createTextNode(String(visible)));
  if (badge) badge.textContent = `${total} event${total === 1 ? '' : 's'}`;
  list.innerHTML = state.audit.items.map(auditEventMarkup).join('') || '<div class="empty audit-empty">No audit events yet.</div>';
  const pagination = $('#audit-pagination');
  if (pagination) pagination.innerHTML = `<div class="pagination"><span>${state.audit.total} total</span><div><button class="small-button" ${state.audit.page <= 1 ? 'disabled' : ''} data-action="changeAuditPage" data-arg="-1">Previous</button><b>Page ${state.audit.page} of ${state.audit.pageCount}</b><button class="small-button" ${state.audit.page >= state.audit.pageCount ? 'disabled' : ''} data-action="changeAuditPage" data-arg="1">Next</button></div></div>`;
}
async function loadAuditIntegrity() {
  const box = $('#audit-integrity');
  if (!box) return;
  let report = null; let failure = '';
  try { report = await api('/api/settings/audit/verify'); } catch (error) { failure = String(error?.message || 'Request failed'); }
  const summary = failure ? { tone: 'neutral', label: 'Integrity unavailable', detail: `Could not verify the audit chain: ${failure}` } : window.auditIntegritySummary(report);
  box.className = `callout audit-integrity ${summary.tone}`;
  box.setAttribute('role', summary.tone === 'danger' ? 'alert' : 'status');
  box.innerHTML = `<b>${esc(summary.label)}</b> ${esc(summary.detail)}${report?.checkedAt ? ` <span class="audit-integrity-time">Checked ${esc(fmtDate(report.checkedAt))}</span>` : ''}`;
}

async function exportAudit(format, button) {
  const from = $('#audit-export-from')?.value || ''; const to = $('#audit-export-to')?.value || '';
  if (from && to && from > to) { toast('The From date must not be after the To date', true); return; }
  try {
    await withButtonBusy(button, async () => {
      const response = await fetch(window.auditExportUrl(format, from, to), { headers: { Accept: format === 'csv' ? 'text/csv' : 'application/json' } });
      if (!response.ok) { let message = 'Audit export failed'; try { const data = await response.json(); message = data.message || message; } catch {} throw new Error(message); }
      const blob = await response.blob();
      const name = (response.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || `vaultback-audit.${format === 'csv' ? 'csv' : 'json'}`;
      const link = document.createElement('a'); link.href = URL.createObjectURL(blob); link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      toast(`Audit log exported as ${format === 'csv' ? 'CSV' : 'JSON'}`);
      auditLoaded = false; void loadAudit();
    }, 'Exporting…');
  } catch (error) { toast(error.message, true); }
}
async function reconcileBackupArtifacts() {
  const confirmed = await appDialog({ title: 'Check historical backups?', message: 'VaultBack will check each historical successful backup in its configured storage. Missing files will be marked expired. No backup files will be deleted.', confirmText: 'Start check', cancelText: 'Cancel' });
  if (!confirmed) return;
  const button = $('#reconcile-artifacts'); const resultBox = $('#artifact-reconcile-result');
  try {
    await withButtonBusy(button, async () => {
      resultBox?.classList.remove('hidden');
      if (resultBox) resultBox.textContent = 'Checking historical backup files…';
      const result = await api('/api/runs/reconcile', { method: 'POST', body: JSON.stringify({}) });
      if (resultBox) {
        resultBox.textContent = result.errors
          ? `Checked ${result.checked} record${result.checked === 1 ? '' : 's'}: ${result.expired} marked expired, ${result.available} available, ${result.errors} could not be checked.`
          : `Checked ${result.checked} record${result.checked === 1 ? '' : 's'}: ${result.expired} marked expired and ${result.available} still available.`;
      }
      await loadCollection('runs');
      toast(result.expired ? `${result.expired} missing backup record${result.expired === 1 ? '' : 's'} marked expired` : 'All historical backup files are available');
    }, 'Checking…');
  } catch (e) { if (resultBox) resultBox.textContent = e.message; toast(e.message, true); }
}
function changeAuditPage(delta) { state.audit.page = Math.max(1, Math.min(state.audit.pageCount, state.audit.page + delta)); void loadAudit(); }

var vaultbackBaseRenderSettings = function() {
  const isAdmin = state.role === 'admin';
  ensureEscalationPanel();
  ensureAuditPanel();
  $('#admin-permission-note').classList.toggle('hidden', isAdmin);
  renderEnvironmentSettings();
  $('#new-user').classList.toggle('hidden', !isAdmin);
  $('#restart-panel')?.classList.toggle('hidden', !isAdmin);
  $('#user-list').innerHTML = '';
  $('#capacity-list').innerHTML = state.capacity.map(item => `<div class="capacity-row"><div><b>${esc(item.name)}</b><small>${formatCapacity(item.freeBytes)} free of ${formatCapacity(item.totalBytes)}</small></div><strong class="capacity-value ${item.usedPercent >= 85 ? 'warning' : ''}">${item.usedPercent === null ? '—' : `${item.usedPercent}% used`}</strong></div>`).join('') || '<div class="empty">Capacity information is unavailable.</div>';
  const notificationForm = $('#notification-form');
  renderNotificationSettingsForm();
  if (!document.body.dataset.settingsBound) {
    document.body.dataset.settingsBound = '1';
    notificationForm?.addEventListener('input', () => { notificationForm.dataset.dirty = '1'; });
    notificationForm?.addEventListener('change', () => { notificationForm.dataset.dirty = '1'; });
    $('#notification-provider').addEventListener('change', updateNotificationFields);
    $('#notification-smtp-security')?.addEventListener('change', updateNotificationFields);
    $('#test-notification').onclick = () => void sendTestNotification();
    $('#runtime-environment')?.addEventListener('change', event => { event.currentTarget.dataset.dirty = '1'; });
    $('#save-notifications').onclick = saveNotifications;
    $('#save-environment').onclick = () => void saveEnvironment(false);
    $('#apply-environment').onclick = () => void saveEnvironment(true);
    $('#export-config').onclick = () => void withButtonBusy($('#export-config'), exportSafeConfig, 'Exporting…');
  }
  collectionControls('users', 'users-controls', 'Search username or role');
  renderCollectionPagination('users', 'users-pagination');
  bindMigrationControls();
  ensureUpdatePanel();
  $('#update-panel')?.classList.toggle('hidden', !isAdmin);
  if (!document.body.dataset.updateBound) {
    document.body.dataset.updateBound = '1';
    $('#check-for-updates')?.addEventListener('click', () => { const button = $('#check-for-updates'); void withButtonBusy(button, () => loadUpdateInfo(true), 'Checking updates…'); });
    $('#install-update')?.addEventListener('click', () => void startUpdate());
  }
  renderUpdatePanel();
  const dependencyPanel = $('#dependency-tools-panel');
  const dependencyHints = dependencyPanel?.querySelectorAll('.hint');
  if (dependencyHints?.[0]) dependencyHints[0].textContent = 'VaultBack uses the native Node driver for connection tests and database discovery. Bundled client and dump utilities are used for backups and restores.';
  if (dependencyHints?.[1]) dependencyHints[1].textContent = 'Repair removes and replaces only the platform-specific portable tools managed by VaultBack. Operating-system installations and PATH entries are ignored.';
  bindDependencyToolsControls();
  const migration = $('#migration-panel');
  if (migration) migration.classList.toggle('hidden', !isAdmin);
  $('#notification-escalation-panel')?.classList.toggle('hidden', !isAdmin);
  $('#audit-panel')?.classList.toggle('hidden', !isAdmin);
  $('#artifact-reconcile-panel')?.classList.toggle('hidden', !isAdmin);
  if (!document.body.dataset.artifactReconcileBound) { document.body.dataset.artifactReconcileBound = '1'; $('#reconcile-artifacts')?.addEventListener('click', () => void reconcileBackupArtifacts()); }
};

function isUserLocked(user) {
  return Boolean(user.lockedUntil && Date.parse(user.lockedUntil) > Date.now());
}

function userManagementActions(user) {
  const unlock = isUserLocked(user) ? `<button class="small-button" data-action="unlockUser" data-arg="${esc(encodeURIComponent(user.id))}">Unlock</button>` : '';
  // Only the primary administrator may clear another user's two-factor authentication (server-enforced as well).
  const resetMfa = state.isPrimary && user.id !== state.userId && user.mfaEnabled ? `<button class="small-button danger" type="button" data-reset-mfa="${esc(user.id)}">Reset 2FA</button>` : '';
  return unlock + resetMfa + userRoleActions(user);
}

async function resetUserMfa(id, button) {
  const user = state.users.find(item => item.id === id);
  if (!user) return;
  const confirmed = await appDialog({ title: `Reset two-factor authentication for ${user.username}?`, message: 'Their authenticator and recovery codes stop working and all their sessions end. They can sign in with the password alone until they enrol again. This is recorded in the audit log.', confirmText: 'Reset 2FA', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  try {
    const result = await withButtonBusy(button, () => api(`/api/auth/users/${encodeURIComponent(user.id)}/mfa/reset`, { method: 'POST' }), 'Resetting…');
    if (!result) return;
    toast(`Two-factor authentication reset for ${result.username}`);
    await loadCollection('users');
  } catch (e) { toast(e.message, true); }
}

function userRoleActions(user) {
  if (user.isPrimary) return `<span class="user-protected">Primary administrator</span>${state.isPrimary ? '<button class="small-button danger" data-action="forceLogoutEveryone">Force logout everyone</button>' : ''}`;
  if (user.role === 'admin') return '<span class="user-protected">Administrator · peer protected</span>';
  return `<button class="small-button" data-action="editUser" data-arg="${esc(encodeURIComponent(user.id))}">Edit</button><button class="small-button danger" data-action="deleteUser" data-arg="${esc(encodeURIComponent(user.id))}">Delete</button><button class="small-button danger" data-action="forceLogoutUser" data-arg="${esc(encodeURIComponent(user.id))}">Force logout</button>`;
}

function renderSettings() {
  if (typeof vaultbackBaseRenderSettings !== 'function') return;
  vaultbackBaseRenderSettings();
  const section = typeof window.renderSettingsWorkspace === 'function' ? window.renderSettingsWorkspace() : 'general';
  renderSettingsUserList();
  if (typeof window.activateSettingsSection === 'function') void window.activateSettingsSection(section);
}

function renderSettingsUserList() {
  if (state.role !== 'admin') return;
  const list = $('#user-list');
  if (!list) return;
  list.innerHTML = state.users.map(user => `<div class="user-row"><div><b>${esc(user.username)}</b><small>${esc(user.role)} · last login ${user.lastLoginAt ? fmtDate(user.lastLoginAt) : 'never'} · ${user.mfaEnabled ? '2FA on' : `<span class="${user.role === 'admin' ? 'user-mfa-off' : ''}">2FA off</span>`}${isUserLocked(user) ? ` · <span class="user-locked">locked until ${esc(fmtDate(user.lockedUntil))}</span>` : ''}</small></div><div class="user-actions">${userManagementActions(user)}</div></div>`).join('') || '<div class="empty">No user accounts match this search.</div>';
  if (!list.dataset.mfaResetBound) {
    list.dataset.mfaResetBound = '1';
    list.addEventListener('click', event => { const button = event.target.closest('[data-reset-mfa]'); if (button) void resetUserMfa(button.dataset.resetMfa, button); });
  }
}

function loadSettingsSection(section) {
  if (!state.csrf || state.currentView !== 'settings') return Promise.resolve();
  const runOnce = (key, work) => {
    if (settingsLoadRequests.has(key)) return settingsLoadRequests.get(key);
    const request = Promise.resolve().then(work).catch(() => {}).finally(() => settingsLoadRequests.delete(key));
    settingsLoadRequests.set(key, request);
    return request;
  };
  if (section === 'general' && state.role === 'admin' && (!state.environment || state.environment.error)) {
    return runOnce('environment', loadEnvironmentSettings);
  }
  if (section === 'notifications' && state.role === 'admin') {
    const requests = [];
    if (!state.notifications) requests.push(runOnce('notification-settings', loadNotificationSettings));
    if (!state.notificationDeliveries) requests.push(runOnce('notification-deliveries', loadNotificationDeliveries));
    return Promise.all(requests);
  }
  if (section === 'execution' && state.role === 'admin' && !state.sourceGroupsLoaded) {
    return runOnce('source-groups', loadSourceGroups);
  }
  if (section === 'maintenance' && state.role === 'admin') {
    if (!state.update) void runOnce('update', loadUpdateInfo);
    void loadDependencyDiagnostics();
  }
  if (section === 'access' && state.role === 'admin' && !state.meta.users) {
    return runOnce('users', () => loadCollection('users'));
  }
  if (section === 'audit' && state.role === 'admin' && !auditLoaded) {
    return runOnce('audit', loadAudit);
  }
  return Promise.resolve();
}

function openUserModal(user = null) {
  const root = document.getElementById('modal-root');
  const form = $('#user-form');
  if (!root || !form) return;
  if (form.parentElement !== root) root.appendChild(form);
  form.dataset.editId = user?.id || '';
  form.querySelector('h4').textContent = user ? 'Edit user' : 'Add user';
  form.querySelector('input[name="username"]').value = user?.username || '';
  form.querySelector('select[name="role"]').value = user?.role || 'operator';
  const password = form.querySelector('input[name="password"]');
  password.value = '';
  password.placeholder = user ? 'Leave blank to keep current password' : 'At least 12 characters';
  form.querySelector('#save-user').textContent = user ? 'Save changes' : 'Add user';
  form.classList.remove('hidden');
  openDialog(form, { onDismiss: closeUserModal, guardUnsaved: true, initialFocus: 'input[name="username"]' });
}

function closeUserModal() {
  const form = $('#user-form');
  if (!form) return;
  form.classList.add('hidden');
  delete form.dataset.editId;
  releaseDialog(form);
}

function editUser(id) {
  const user = state.users.find(item => item.id === decodeURIComponent(id));
  if (!user || user.isPrimary || user.role === 'admin') {
    toast('Administrator accounts cannot be modified by another administrator', true);
    return;
  }
  openUserModal(user);
}

async function saveUser() {
  const form = $('#user-form');
  const submit = $('#save-user');
  if (!form || !submit) return;
  try {
    await withButtonBusy(submit, async () => {
    const data = Object.fromEntries(new FormData(form));
    const editId = form.dataset.editId;
    if (!editId && String(data.password || '').length < 12) throw new Error('Use a password of at least 12 characters');
    if (editId && data.password === '') delete data.password;
    const endpoint = editId ? `/api/auth/users/${encodeURIComponent(editId)}` : '/api/auth/users';
    await api(endpoint, { method: editId ? 'PATCH' : 'POST', body: JSON.stringify(data) });
    toast(editId ? 'User updated' : 'User added');
    form.reset();
    closeUserModal();
    await loadCollection('users');
    }, 'Saving user…');
  } catch (e) {
    toast(e.message, true);
  }
}

async function unlockUser(id, button = null) {
  const user = state.users.find(item => item.id === decodeURIComponent(id));
  if (!user) return;
  try {
    const result = await withButtonBusy(button, () => api(`/api/auth/users/${encodeURIComponent(user.id)}/unlock`, { method: 'POST' }), 'Unlocking…');
    if (!result) return;
    toast(`${result.username} can sign in again`);
    await loadCollection('users');
  } catch (e) { toast(e.message, true); }
}

async function forceLogoutUser(id, button = null) {
  const user = state.users.find(item => item.id === decodeURIComponent(id));
  if (!user || user.isPrimary || user.role === 'admin') return toast('Only operator and viewer sessions can be revoked here', true);
  const confirmed = await appDialog({ title: `Force logout ${user.username}?`, message: 'All active sessions for this user will stop working immediately.', confirmText: 'Force logout', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  try {
    const result = await withButtonBusy(button, () => api(`/api/auth/users/${encodeURIComponent(user.id)}/logout-sessions`, { method: 'POST' }), 'Signing out…');
    if (!result) return;
    toast(`${result.sessionsClosed} session${result.sessionsClosed === 1 ? '' : 's'} closed`);
    await loadCollection('users');
    await loadSessions();
  } catch (e) { toast(e.message, true); }
}

async function forceLogoutLowerSessions() {
  const confirmed = await appDialog({ title: 'Force logout operators and viewers?', message: 'All active sessions belonging to operator and viewer accounts will stop working immediately.', confirmText: 'Force logout', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  try {
    const result = await withButtonBusy($('#logout-lower-sessions'), () => api('/api/auth/sessions/logout-lower', { method: 'POST' }), 'Signing out…');
    if (!result) return;
    toast(`${result.sessionsClosed} session${result.sessionsClosed === 1 ? '' : 's'} closed`);
    await loadSessions();
  } catch (e) { toast(e.message, true); }
}

async function forceLogoutEveryone() {
  if (!state.isPrimary) return toast('Only the first administrator can force logout everyone', true);
  const confirmed = await appDialog({ title: 'Force logout everyone?', message: 'Every active session, including this administrator session, will stop working immediately. You will need to sign in again.', confirmText: 'Logout everyone', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  try {
    const result = await withButtonBusy($('#logout-all-sessions'), () => api('/api/auth/sessions/logout-all', { method: 'POST' }), 'Signing out…');
    if (!result) return;
    toast(`${result.sessionsClosed} session${result.sessionsClosed === 1 ? '' : 's'} closed`);
    setTimeout(() => location.reload(), 500);
  } catch (e) { toast(e.message, true); }
}

// Shows the restart in #restart-status: restarting, then success (and a reload) or a timeout with
// guidance. Shared by "Restart application" and "Save and restart" for the environment.
function setRestartStatus(text, tone = '') {
  const status = $('#restart-status');
  if (!status) return;
  status.textContent = text;
  status.dataset.tone = tone;
  status.classList.toggle('hidden', !text);
}
async function confirmServerRestart(button) {
  setRestartStatus('Restarting VaultBack. Waiting for the server to stop and come back…', 'progress');
  if (button) setBusyButtonLabel(button, 'Waiting for restart…');
  try {
    await waitForRestartedServer();
  } catch (error) {
    setRestartStatus(error.message, 'danger');
    toast(error.message, true);
    return false;
  }
  setRestartStatus('VaultBack restarted. Reloading…', 'success');
  toast('VaultBack restarted. Reloading…');
  await new Promise(resolve => setTimeout(resolve, 600));
  window.location.reload();
  return true;
}
async function restartApplication() {
  const confirmed = await appDialog({ title: 'Restart VaultBack?', message: 'The application will briefly disconnect. Any backup currently running may be interrupted. Use this only when the service can be restarted by PM2, aaPanel, Docker, or another process manager.', confirmText: 'Restart application', cancelText: 'Cancel', danger: true });
  if (!confirmed) return;
  const button = $('#restart-app');
  try {
    await withButtonBusy(button, async () => {
      const result = await api('/api/settings/restart', { method: 'POST' });
      if (!result) return;
      await confirmServerRestart(button);
    }, 'Restarting…');
  } catch (e) {
    setRestartStatus('');
    toast(e.message, true);
  }
}

if ($('#refresh-sessions')) $('#refresh-sessions').onclick = () => void withButtonBusy($('#refresh-sessions'), loadSessions, 'Refreshing…');
if ($('#logout-lower-sessions')) $('#logout-lower-sessions').onclick = forceLogoutLowerSessions;
if ($('#logout-all-sessions')) $('#logout-all-sessions').onclick = forceLogoutEveryone;
if ($('#restart-app')) $('#restart-app').onclick = restartApplication;

function renderSessionPagination() {
  const host = $('#sessions-pagination');
  const meta = state.sessionInfo || { page: 1, pageSize: 25, pageCount: 1, total: 0 };
  if (!host) return;
  const first = meta.total ? ((meta.page - 1) * meta.pageSize) + 1 : 0;
  const last = Math.min(meta.total, meta.page * meta.pageSize);
  host.innerHTML = `<div class="pagination"><span>Showing ${first}–${last} of ${meta.total}</span><div><button class="small-button" data-session-page="first" ${meta.page <= 1 ? 'disabled' : ''}>First</button><button class="small-button" data-session-page="prev" ${meta.page <= 1 ? 'disabled' : ''}>Previous</button><b>Page ${meta.page} of ${meta.pageCount}</b><button class="small-button" data-session-page="next" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Next</button><button class="small-button" data-session-page="last" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Last</button></div></div>`;
  host.querySelectorAll('button[data-session-page]').forEach(button => button.onclick = () => {
    const action = button.dataset.sessionPage;
    state.list.sessions.page = action === 'first' ? 1 : action === 'last' ? meta.pageCount : action === 'prev' ? Math.max(1, meta.page - 1) : Math.min(meta.pageCount, meta.page + 1);
    void loadSessions();
  });
}

if ($('#refresh-sessions')) $('#refresh-sessions').onclick = () => void withButtonBusy($('#refresh-sessions'), loadSessions, 'Refreshing…');
if ($('#sessions-page-size')) $('#sessions-page-size').onchange = event => {
  state.list.sessions.pageSize = Number(event.target.value);
  state.list.sessions.page = 1;
  void loadSessions();
};

function renderApiUsage() {
  const usage = state.apiUsage || { enabled: false, items: [], total: 0, page: 1, pageSize: 25, pageCount: 1, limit: 800 };
  const note = $('#api-usage-note');
  const table = $('#api-usage-table');
  if (!table) return;
  if (note) {
    note.classList.remove('hidden');
    note.innerHTML = usage.enabled
      ? `<b>Current window</b><br>Usage resets at ${esc(fmtDate(usage.resetAt))}. This table excludes login and setup attempts.`
      : '<b>Rate limiting is disabled in development.</b><br>The table shows observed API traffic, but requests are not blocked by the production limit.';
  }
  table.innerHTML = (usage.items || []).map(item => {
    const limit = Math.max(1, Number(item.limit || usage.limit || 800));
    const percent = Math.min(100, Math.round((Number(item.requests || 0) / limit) * 100));
    return `<tr><td><b>${esc(item.ip)}</b><small>Current one-minute window</small></td><td><strong>${esc(item.requests)}</strong> / ${esc(limit)}</td><td><div class="usage-meter" aria-label="${esc(percent)} percent of limit used"><span style="width:${percent}%"></span></div><small>${esc(item.remaining)} remaining</small></td><td>${esc(fmtDate(item.resetAt))}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="empty">No API requests observed in the current window.</td></tr>';
  renderApiUsagePagination();
}

function renderApiUsagePagination() {
  const host = $('#api-usage-pagination');
  const meta = state.apiUsage || { page: 1, pageSize: 25, pageCount: 1, total: 0 };
  if (!host) return;
  const first = meta.total ? ((meta.page - 1) * meta.pageSize) + 1 : 0;
  const last = Math.min(meta.total, meta.page * meta.pageSize);
  host.innerHTML = `<div class="pagination"><span>Showing ${first}–${last} of ${meta.total}</span><div><button class="small-button" data-api-usage-page="first" ${meta.page <= 1 ? 'disabled' : ''}>First</button><button class="small-button" data-api-usage-page="prev" ${meta.page <= 1 ? 'disabled' : ''}>Previous</button><b>Page ${meta.page} of ${meta.pageCount}</b><button class="small-button" data-api-usage-page="next" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Next</button><button class="small-button" data-api-usage-page="last" ${meta.page >= meta.pageCount ? 'disabled' : ''}>Last</button></div></div>`;
  host.querySelectorAll('button[data-api-usage-page]').forEach(button => button.onclick = () => {
    const action = button.dataset.apiUsagePage;
    const options = state.list.apiUsage;
    options.page = action === 'first' ? 1 : action === 'last' ? meta.pageCount : action === 'prev' ? Math.max(1, meta.page - 1) : Math.min(meta.pageCount, meta.page + 1);
    void loadSessions();
  });
}

function renderSessionsWithUsage() {
  const policy = state.sessionInfo?.rateLimit;
  const policyHost = $('#sessions-policy');
  const table = $('#sessions-table');
  const count = $('#sessions-count');
  if (!policyHost || !table) return;
  const enabled = Boolean(policy?.enabled);
  policyHost.innerHTML = `<article class="session-policy-card"><span class="kicker">ENVIRONMENT</span><strong>${esc(policy?.environment || 'development')}</strong><small>${enabled ? 'Production protections active' : 'API rate limit off in development; login limits stay on'}</small></article><article class="session-policy-card"><span class="kicker">API LIMIT</span><strong>${enabled ? `${esc(policy?.requestsPerMinute || 800)} / min` : 'Disabled'}</strong><small>Per client IP address</small></article><article class="session-policy-card"><span class="kicker">AUTH LIMIT</span><strong>${policy?.authenticationEnabled || enabled ? `${esc(policy?.authenticationAttempts || 10)} / ${esc(policy?.authenticationWindowMinutes || 15)} min` : 'Disabled'}</strong><small>Login and setup attempts per IP${policy?.accountLockoutThreshold ? ` · account locks after ${esc(policy.accountLockoutThreshold)} failures` : ''}</small></article><article class="session-policy-card"><span class="kicker">CLIENT ADDRESS</span><strong>${esc(policy?.trustProxy || 'Socket address')}</strong><small>Set with TRUST_PROXY</small></article><article class="session-policy-card"><span class="kicker">STORAGE</span><strong>${esc(policy?.storage || 'Server memory')}</strong><small>Not persisted between restarts</small></article>`;
  const items = state.sessions || [];
  const logoutAll = $('#logout-all-sessions');
  if (logoutAll) logoutAll.classList.toggle('hidden', !state.isPrimary);
  const pageSize = $('#sessions-page-size');
  if (pageSize) pageSize.value = String(state.list.sessions.pageSize);
  if (count) count.textContent = `Active sessions · ${state.sessionInfo?.total ?? items.length}`;
  table.innerHTML = items.map(session => `<tr><td><b>${esc(session.username)}</b>${session.isCurrent ? '<small>This browser</small>' : ''}</td><td><span class="tag">${esc(session.role)}</span></td><td>${esc(fmtDate(session.createdAt))}</td><td>${esc(fmtDate(session.expiresAt))}</td><td><span class="status ${session.isCurrent ? 'success' : 'running'}">${session.isCurrent ? 'Current' : 'Open'}</span></td></tr>`).join('') || '<tr><td colspan="5" class="empty">No open sessions.</td></tr>';
  renderSessionPagination();
  renderApiUsage();
}

var sessionsRefreshTimer = null;
var sessionsRefreshInFlight = false;

function syncSessionsRefreshPolling() {
  if (sessionsRefreshTimer) clearInterval(sessionsRefreshTimer);
  sessionsRefreshTimer = null;
}

async function loadSessions() {
  if (state.role !== 'admin' || sessionsRefreshInFlight) return;
  sessionsRefreshInFlight = true;
  syncSessionsRefreshPolling();
  try {
    const sessionsOptions = state.list.sessions;
    const usageOptions = state.list.apiUsage || (state.list.apiUsage = { page: 1, pageSize: 25 });
    const sessionsQuery = new URLSearchParams({ page: String(sessionsOptions.page), pageSize: String(sessionsOptions.pageSize) });
    const usageQuery = new URLSearchParams({ page: String(usageOptions.page), pageSize: String(usageOptions.pageSize) });
    const [sessionInfo, apiUsage] = await Promise.all([api(`/api/auth/sessions?${sessionsQuery}`), api(`/api/settings/rate-limit-usage?${usageQuery}`)]);
    state.sessionInfo = sessionInfo;
    sessionsOptions.page = sessionInfo.page;
    sessionsOptions.pageSize = sessionInfo.pageSize;
    state.sessions = sessionInfo.items || [];
    state.apiUsage = apiUsage;
    usageOptions.page = apiUsage.page;
    usageOptions.pageSize = apiUsage.pageSize;
    renderSessionsWithUsage();
    connectRealtime();
  } catch (e) { toast(e.message, true); }
  finally { sessionsRefreshInFlight = false; }
}

if ($('#refresh-sessions')) $('#refresh-sessions').onclick = () => void withButtonBusy($('#refresh-sessions'), loadSessions, 'Refreshing…');
if ($('#api-usage-page-size')) $('#api-usage-page-size').onchange = event => {
  state.list.apiUsage = state.list.apiUsage || { page: 1, pageSize: 25 };
  state.list.apiUsage.pageSize = Number(event.target.value);
  state.list.apiUsage.page = 1;
  void loadSessions();
};


// Section links keep long administration pages navigable without hiding evidence.
function initializeWorkspaceSections() {
  for (const view of ['recovery']) {
    const root = document.getElementById(`view-${view}`);
    if (!root || root.querySelector('.section-jump-nav')) continue;
    const sections = [...root.querySelectorAll('.panel')].filter(panel => panel.querySelector('h3'));
    const nav = document.createElement('nav');
    nav.className = 'section-jump-nav';
    nav.setAttribute('aria-label', `${view === 'settings' ? 'Settings' : 'Recovery'} sections`);
    sections.forEach((panel, index) => {
      if (panel.classList.contains('admin-only-setting') && state.role !== 'admin') return;
      if (!panel.id) panel.id = `${view}-section-${index}`;
      const link = document.createElement('a');
      link.href = `#${panel.id}`;
      link.textContent = panel.querySelector('h3').textContent;
      nav.appendChild(link);
    });
    root.querySelector('.section-intro')?.after(nav);
  }
}

initializeWorkspaceSections();


setInterval(() => { if (state.currentView === 'dashboard') renderOverviewOperations(); }, 15000);

initializeExecutionUi();
