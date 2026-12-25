/* Engagement button (feat/board-engagement-link).
 *
 * In a program's workspace header: "Engagement" opens the program's page on its
 * bounty platform (Bugcrowd engagement, HackerOne program, ...) in a new tab.
 * The link is the one set here (synced preference bounty-board-engagement-links,
 * {program id: https URL}), else the one the server found in the program's
 * scope-pull.json or testing-policy.md, in the shared scopes/<program>/ folder or
 * the program's own scope/ (program.engagement). Without
 * either the button reads "Set engagement link". The pencil edits or clears it.
 */
(() => {
  'use strict';
  const KEY = 'bounty-board-engagement-links';
  const URL_RE = /^https:\/\/[^\s<>"'`\x00-\x1f]{1,490}$/;
  const PLATFORMS = [[/^https:\/\/(www\.)?hackerone\.com\//, 'HackerOne'], [/^https:\/\/(www\.)?bugcrowd\.com\//, 'Bugcrowd'],
    [/^https:\/\/(app\.)?intigriti\.com\//, 'Intigriti'], [/^https:\/\/(www\.)?yeswehack\.com\//, 'YesWeHack']];
  const platformOf = url => PLATFORMS.find(([re]) => re.test(url))?.[1] || '';
  function links() {
    try {
      const raw = window.BoardPreferences?.get(KEY) ?? localStorage.getItem(KEY);
      const value = raw ? JSON.parse(raw) : {};
      return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    } catch { return {}; }
  }
  function save(next) {
    const value = JSON.stringify(next);
    if (window.BoardPreferences?.set) window.BoardPreferences.set(KEY, value);
    else try { localStorage.setItem(KEY, value); } catch {}
  }
  // {url, source: 'set'|'scope-pull.json'|'testing-policy.md'} or null.
  function linkFor(program) {
    const own = links()[program.id];
    if (typeof own === 'string' && URL_RE.test(own)) return {url: own, source: 'set'};
    const found = program.engagement;
    return found && typeof found.url === 'string' && URL_RE.test(found.url) ? {url: found.url, source: String(found.source || '')} : null;
  }
  function h(tag, props = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'text') node.textContent = v;
      else if (k === 'className') node.className = v;
      else if (k === 'dataset') Object.assign(node.dataset, v);
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    node.append(...children.filter(c => c != null));
    return node;
  }
  const icon = name => h('i', {className: `fa fa-${name}`, 'aria-hidden': 'true'});

  function openEditor(ctx, program) {
    const current = linkFor(program);
    const own = links()[program.id];
    const dialog = h('dialog', {className: 'engagement-dialog', 'aria-labelledby': 'engagement-dialog-title'});
    const input = h('input', {type: 'url', name: 'engagement-url', className: 'engagement-input', spellcheck: 'false', autocomplete: 'off',
      placeholder: 'https://bugcrowd.com/engagements/...', 'aria-label': 'Engagement link'});
    input.value = current?.url || '';
    const hint = h('p', {className: 'hint', dataset: {engagementHint: ''}, role: 'status',
      text: current && current.source !== 'set' ? `Found in ${current.source}. Save a link here to replace it.` : 'The program page on its platform: a Bugcrowd engagement, a HackerOne program, or any https link.'});
    const close = () => { dialog.close(); dialog.remove(); };
    const saveButton = h('button', {type: 'submit', className: 'button primary sm', dataset: {engagementSave: ''}, text: 'Save'});
    const form = h('form', {method: 'dialog', novalidate: true, onsubmit: event => {
      event.preventDefault();
      const url = input.value.trim();
      if (!URL_RE.test(url)) { hint.textContent = 'Use a full https:// link without spaces.'; hint.dataset.tone = 'warn'; input.focus(); return; }
      save({...links(), [program.id]: url});
      close();
      ctx.render();
    }},
    h('h2', {id: 'engagement-dialog-title', text: `Engagement link: ${program.name || program.id}`}),
    input, hint,
    h('div', {className: 'engagement-actions'},
      typeof own === 'string' ? h('button', {type: 'button', className: 'button subtle sm', dataset: {engagementClear: ''},
        text: program.engagement?.url ? 'Use the found link' : 'Remove link',
        onclick: () => { const next = links(); delete next[program.id]; save(next); close(); ctx.render(); }}) : null,
      h('span', {className: 'engagement-spacer'}),
      h('button', {type: 'button', className: 'button subtle sm', text: 'Cancel', onclick: close}),
      saveButton));
    dialog.append(form);
    dialog.addEventListener('cancel', () => dialog.remove());
    document.body.append(dialog);
    dialog.showModal();
    input.focus(); input.select();
  }

  window.registerBoardModule?.({
    name: 'engagement-link',
    afterRender(ctx) {
      document.querySelectorAll('[data-engagement-wrap]').forEach(el => el.remove());
      if (ctx.state.view !== 'program') return;
      const program = ctx.currentProgram?.();
      const switcher = document.querySelector('.titlebar .switcher');
      if (!program || !switcher) return;
      const link = linkFor(program);
      const platform = link ? platformOf(link.url) : '';
      const wrap = h('span', {className: 'engagement-wrap', dataset: {engagementWrap: ''}});
      if (link) {
        wrap.append(h('a', {className: 'button primary', href: link.url, target: '_blank', rel: 'noopener noreferrer', dataset: {engagement: link.source},
          title: `Open ${platform || 'the program page'} in a new tab: ${link.url}`}, icon('external-link'), h('span', {text: 'Engagement'})),
        h('button', {type: 'button', className: 'button subtle icon-only', dataset: {engagementEdit: ''}, 'aria-label': 'Edit the engagement link',
          title: 'Edit the engagement link', onclick: () => openEditor(ctx, program)}, icon('pencil')));
      } else {
        wrap.append(h('button', {type: 'button', className: 'button', dataset: {engagementEdit: ''}, title: 'Save the program page on its platform for one-click access',
          onclick: () => openEditor(ctx, program)}, icon('link'), h('span', {text: 'Set engagement link'})));
      }
      switcher.prepend(wrap);
    },
  });
})();
