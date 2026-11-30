'use strict';
// One shared modal dialog manager. Every dialog in the GUI goes through it, so the dialog stack,
// role and labelling, initial focus, Escape, the Tab focus trap, backdrop dismissal, the unsaved-change
// guard and focus return are implemented once.
//
// Feature code renders the dialog, then calls openDialog(element, options). Its own close function
// (also used after a successful save) removes or hides the element and calls releaseDialog(element).
// Escape, a backdrop click and controls with data-action="dismissDialog" go through
// requestDialogClose(element), which asks before discarding a form the user has changed.
(function (global) {
  const stack = [];
  let sequence = 0;
  const FOCUSABLE = [
    'button:not(:disabled)', 'a[href]', 'input:not(:disabled):not([type="hidden"])', 'select:not(:disabled)',
    'textarea:not(:disabled)', 'summary', '[tabindex]:not([tabindex="-1"])'
  ].join(',');
  const FIELDS = 'input:not(:disabled):not([type="hidden"]):not([type="search"]),select:not(:disabled),textarea:not(:disabled)';

  const doc = () => global.document;
  const isVisible = el => Boolean(el) && (typeof el.getClientRects !== 'function' || el.getClientRects().length > 0);
  const isClosed = entry => !entry.element.isConnected || Boolean(entry.element.classList?.contains('hidden'));
  const focusableIn = dialog => [...dialog.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && isVisible(el));
  const attr = value => String(value).replace(/["\\]/g, '\\$&');

  // A selector that finds the opener again after a re-render replaced it (for example when loadAll
  // re-renders the backup history table while a dialog is open).
  function openerLocator(el) {
    if (!el || typeof el.getAttribute !== 'function' || el === doc().body) return '';
    if (el.id) return `[id="${attr(el.id)}"]`;
    const action = el.getAttribute('data-action');
    if (!action) return '';
    let selector = `[data-action="${attr(action)}"]`;
    for (const name of ['data-arg', 'data-arg2']) {
      const value = el.getAttribute(name);
      if (value !== null) selector += `[${name}="${attr(value)}"]`;
    }
    return selector;
  }

  function resolveTarget(target, within) {
    if (!target) return null;
    if (typeof target === 'function') return resolveTarget(target(), within);
    if (typeof target === 'string') return (within || doc()).querySelector(target);
    return target;
  }

  function tryFocus(el) {
    if (!el || el.isConnected === false || el.disabled || !isVisible(el) || typeof el.focus !== 'function') return false;
    el.focus();
    return true;
  }

  function initialFocus(element, preferred) {
    const target = resolveTarget(preferred, element)
      || element.querySelector('[data-autofocus]')
      || [...element.querySelectorAll(FIELDS)].find(el => isVisible(el))
      || focusableIn(element)[0];
    if (tryFocus(target)) return;
    if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1');
    element.focus?.();
  }

  function label(element, labelledBy) {
    if (labelledBy) { element.setAttribute('aria-labelledby', labelledBy); return; }
    if (element.getAttribute('aria-labelledby') || element.getAttribute('aria-label')) return;
    const heading = element.querySelector('h1,h2,h3,h4');
    if (!heading) return;
    if (!heading.id) heading.id = `${element.id || `dialog-${++sequence}`}-title`;
    element.setAttribute('aria-labelledby', heading.id);
  }

  function restoreFocus(entry) {
    const top = stack[stack.length - 1];
    const inside = el => !top || (el && top.element.contains(el));
    const candidates = [
      () => entry.opener,
      () => entry.locator ? doc().querySelector(entry.locator) : null,
      () => resolveTarget(entry.returnFocus),
      () => top ? null : doc().getElementById('main-content')
    ];
    for (const candidate of candidates) {
      const el = candidate();
      if (el && inside(el) && tryFocus(el)) return;
    }
    if (top) initialFocus(top.element);
  }

  function detach(entry) {
    entry.element.removeEventListener('input', entry.onEdit, true);
    entry.element.removeEventListener('change', entry.onEdit, true);
    entry.backdrop.removeEventListener('pointerdown', entry.onPointerDown);
    entry.backdrop.removeEventListener('click', entry.onBackdropClick);
    if (!stack.some(other => other.bodyClass === entry.bodyClass)) doc().body.classList.remove(entry.bodyClass);
  }

  /** Releases a dialog that its own close function has removed or hidden, and returns focus. */
  function releaseDialog(element) {
    const index = stack.findIndex(entry => entry.element === element);
    if (index < 0) return false;
    const [entry] = stack.splice(index, 1);
    detach(entry);
    const active = doc().activeElement;
    const focusLost = !active || active === doc().body || active.isConnected === false || element.contains(active);
    if (index === stack.length || focusLost) restoreFocus(entry);
    return true;
  }

  // Dialogs whose element was removed or hidden without releaseDialog() leave the stack here.
  function prune() {
    for (const entry of [...stack]) if (isClosed(entry)) releaseDialog(entry.element);
  }

  /**
   * Registers a rendered dialog. Options:
   * - onDismiss(reason): closes it for Escape, the backdrop and dismissDialog controls (omit to keep it open)
   * - role: 'dialog' (default) or 'alertdialog'; labelledBy: id of the visible title
   * - initialFocus: element, selector or function; default is the first form field, then the first control
   * - guardUnsaved: ask before dismissing after the user changed a field
   * - backdrop: element whose own clicks dismiss (default: the dialog element); dismissOnBackdrop: false to disable
   * - opener / returnFocus: where focus returns (default: the focused element, then a re-rendered copy of it)
   * - bodyClass: class kept on <body> while open (default 'modal-open')
   */
  function openDialog(element, options = {}) {
    if (!element) return null;
    prune();
    const existing = stack.find(entry => entry.element === element);
    if (existing) return existing;
    element.setAttribute('role', options.role || element.getAttribute('role') || 'dialog');
    element.setAttribute('aria-modal', 'true');
    label(element, options.labelledBy);
    const active = options.opener !== undefined ? options.opener : doc().activeElement;
    const opener = active && active !== doc().body && !element.contains(active) ? active : null;
    const entry = {
      element,
      backdrop: options.backdrop || element,
      opener,
      locator: openerLocator(opener),
      returnFocus: options.returnFocus || null,
      onDismiss: typeof options.onDismiss === 'function' ? options.onDismiss : null,
      guardUnsaved: Boolean(options.guardUnsaved),
      bodyClass: options.bodyClass || 'modal-open',
      dirty: false,
      confirming: false,
      pressedBackdrop: null
    };
    entry.onEdit = event => {
      if (!entry.guardUnsaved || event.isTrusted === false) return;
      if (event.target?.matches?.('[type="search"],[data-dialog-ignore-dirty]')) return;
      entry.dirty = true;
    };
    entry.onPointerDown = event => { entry.pressedBackdrop = event.target === entry.backdrop; };
    entry.onBackdropClick = event => {
      const pressed = entry.pressedBackdrop; entry.pressedBackdrop = null;
      if (event.target !== entry.backdrop || pressed === false) return;
      void requestDialogClose(element, 'backdrop');
    };
    element.addEventListener('input', entry.onEdit, true);
    element.addEventListener('change', entry.onEdit, true);
    if (entry.onDismiss && options.dismissOnBackdrop !== false) {
      entry.backdrop.addEventListener('pointerdown', entry.onPointerDown);
      entry.backdrop.addEventListener('click', entry.onBackdropClick);
    }
    stack.push(entry);
    doc().body.classList.add(entry.bodyClass);
    initialFocus(element, options.initialFocus);
    return entry;
  }

  /** Escape, backdrop and Cancel path: asks first when the form has unsaved changes. */
  async function requestDialogClose(element, reason = 'dismiss') {
    prune();
    const entry = element ? stack.find(item => item.element === element) : stack[stack.length - 1];
    if (!entry || !entry.onDismiss || entry.confirming) return false;
    if (entry.guardUnsaved && entry.dirty) {
      entry.confirming = true;
      let discard = false;
      try {
        discard = typeof global.appDialog === 'function' && await global.appDialog({
          title: 'Discard unsaved changes?',
          message: 'This form has changes that have not been saved. Close it and lose them?',
          confirmText: 'Discard changes',
          cancelText: 'Keep editing',
          danger: true
        });
      } finally { entry.confirming = false; }
      if (!discard || !stack.includes(entry)) return false;
    }
    entry.onDismiss(reason);
    return true;
  }

  function isDialogDirty(element) { return Boolean(stack.find(entry => entry.element === element)?.dirty); }
  function openDialogCount() { prune(); return stack.length; }

  function onKeydown(event) {
    if (event.key !== 'Escape' && event.key !== 'Tab') return;
    prune();
    const entry = stack[stack.length - 1];
    if (!entry) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      void requestDialogClose(entry.element, 'escape');
      return;
    }
    const controls = focusableIn(entry.element);
    const active = doc().activeElement;
    if (!controls.length) { event.preventDefault(); entry.element.focus?.(); return; }
    const first = controls[0];
    const last = controls[controls.length - 1];
    const outside = !entry.element.contains(active);
    if (event.shiftKey && (active === first || outside)) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || outside)) { event.preventDefault(); first.focus(); }
  }

  if (doc()?.addEventListener) doc().addEventListener('keydown', onKeydown, true);
  Object.assign(global, { openDialog, releaseDialog, requestDialogClose, isDialogDirty, openDialogCount });
  if (typeof module !== 'undefined' && module.exports) module.exports = { openDialog, releaseDialog, requestDialogClose, isDialogDirty, openDialogCount, openerLocator };
})(typeof window !== 'undefined' ? window : globalThis);
