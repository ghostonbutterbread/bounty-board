/* Recon map (feat/board-recon-map): the visual layer of Recon intel.
 *
 * Overview (#/recon): a filter row (the program filter, chips), a program map
 * (treemap: tile area ~ log of the chosen surface metric, color = how deeply
 * the program has been worked, a star for findings) and a JavaScript panel
 * (one row per program: JS bytes, what kind of JS (.js / .mjs / other, files
 * using ES module imports), how far it has been worked (pulled -> packetized
 * -> swept -> deep reviewed) and the lenses applied). The table below is the
 * same slice of programs (the map's table view).
 *
 * Program (#/recon?p=..): a host map (same encoding per host, out of scope in
 * gray), the depth funnel, JavaScript at a glance, high-signal parameters and
 * hosts by category with the lanes each was tested in, the unreviewed JS files
 * with the most signals, and data notes (stale params.txt, how counts are
 * made). A host tile, or any host name, opens the host drawer
 * (GET /api/recon/host): paths, parameters, what was tested and how it ended,
 * coverage questions, findings, MapStore entries and gadgets, JS, example URLs.
 *
 * Every target URL is a real link (http/https only, new tab, no referrer):
 * clicking opens the target in your browser. Nothing is fetched by the Board.
 * "/" focuses the filter of the current view. State lives in the hash
 * (recon-intel.js parseQuery: mk, mf, hk, hf, host) so views can be bookmarked.
 */
(function (root) {
  'use strict';

  // ---- pure helpers (exported for Node tests) ------------------------------
  // Squarified treemap (Bruls, Huizing, van Wijk). values: positive numbers in
  // display order (largest first works best). Returns one rect per value, in
  // the same order, inside (x, y, w, h).
  function squarify(values, x, y, w, h) {
    const out = [];
    const total = values.reduce((a, b) => a + (b > 0 ? b : 0), 0);
    if (!total || w <= 0 || h <= 0) return values.map(() => ({x, y, w: 0, h: 0}));
    const scale = (w * h) / total;
    const areas = values.map(v => (v > 0 ? v : 0) * scale);
    const worst = (row, side) => {
      const sum = row.reduce((a, b) => a + b, 0), max = Math.max(...row), min = Math.min(...row);
      return min <= 0 ? Infinity : Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
    };
    let i = 0;
    while (i < areas.length) {
      if (areas[i] <= 0) { out.push({x, y, w: 0, h: 0}); i++; continue; }
      const side = Math.min(w, h);
      let row = [areas[i]], j = i + 1, best = worst(row, side);
      while (j < areas.length && areas[j] > 0) {
        const next = worst([...row, areas[j]], side);
        if (next > best) break;
        row.push(areas[j]); best = next; j++;
      }
      const sum = row.reduce((a, b) => a + b, 0), thick = sum / side;
      let offset = 0;
      for (const area of row) {
        const len = area / thick;
        out.push(w >= h ? {x, y: y + offset, w: thick, h: len} : {x: x + offset, y, w: len, h: thick});
        offset += len;
      }
      if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
      i = j;
    }
    return out;
  }
  // Tile weight: log of the metric, so a 3M-URL program does not hide the rest
  // (the tile still prints the real number). Zero or unknown: no tile.
  const weight = n => (typeof n === 'number' && n > 0 ? Math.log10(n + 1) ** 1.5 + 0.05 : 0);
  // Tiles drawn before the rest fold into one "+N smaller" tile (it opens them all).
  const TILE_LIMIT = 60;
  // Paths of static files (scripts, styles, images, fonts): counted, not listed, in the host drawer.
  const STATIC_PATH = /\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot|mp4|webm|mp3)$/i;
  const isStaticPath = path => STATIC_PATH.test(String(path || '').split('?')[0]);

  const num = v => v && typeof v === 'object' ? (typeof v.value === 'number' ? v.value : null) : (typeof v === 'number' ? v : null);
  const approxOf = v => !!(v && typeof v === 'object' && v.approximate);
  // How deeply a program has been worked (overview). Thresholds are a first guess; the legend states them.
  const PROGRAM_DEPTH = ['Untouched', 'Touched', 'Tested', 'Deep'];
  function programDepth(row) {
    const runs = num(row.test_runs) || 0, questions = num(row.coverage_questions) || 0, reviewed = num(row.coverage_reviewed) || 0;
    if (!runs && !questions) return 0;
    if (reviewed >= 25 || runs >= 200) return 3;
    if (reviewed >= 1 || runs >= 20) return 2;
    return 1;
  }
  // How deeply a host has been worked (program view).
  const HOST_DEPTH = ['Untouched', 'Mapped', 'Tested', 'Bounded'];
  function hostDepth(row) {
    if ((row.coverage_reviewed || 0) > 0) return 3;
    if ((row.test_runs || 0) > 0) return 2;
    if ((row.coverage_questions || 0) > 0 || (row.observations || 0) > 0) return 1;
    return 0;
  }
  // High-signal host names, by what they usually expose.
  const HOST_SIGNALS = [
    ['api', 'API', /(^|[.-])(api|apis|graphql|gql|rpc|ws|wss|grpc|rest|gateway|gw)\d*([.-]|$)/],
    ['auth', 'Auth / SSO', /(^|[.-])(auth|sso|oauth|oidc|saml|login|signin|signon|id|idp|identity|accounts?|session|passport)\d*([.-]|$)/],
    ['admin', 'Admin / internal', /(^|[.-])(admin|administrator|internal|intranet|staff|corp|console|panel|cp|manage|management|backoffice|backend|dashboard|ops|support)\d*([.-]|$)/],
    ['nonprod', 'Non-production', /(^|[.-])(dev|develop|development|stage|staging|stag|stg|test|testing|qa|uat|sandbox|sbx|beta|alpha|preview|demo|preprod|pre|canary|debug|old|legacy|v1)\d*([.-]|$)/],
    ['money', 'Payments', /(^|[.-])(pay|payment|payments|billing|checkout|wallet|invoice|invoices|shop|store|cart|subscriptions?)\d*([.-]|$)/],
    ['files', 'Files / uploads', /(^|[.-])(upload|uploads|files?|media|storage|s3|blob|docs?|share|download|downloads|cloud|drive)\d*([.-]|$)/],
    ['tools', 'Tooling', /(^|[.-])(jira|git|gitlab|github|jenkins|ci|grafana|kibana|sentry|vpn|confluence|wiki|status|monitor|metrics|prometheus|elastic)\d*([.-]|$)/],
  ];
  // Only the subdomain labels count: the registrable name (last two labels) says nothing.
  function hostSignals(host) {
    const name = String(host || '').toLowerCase().split('.').slice(0, -2).join('.');
    return name ? HOST_SIGNALS.filter(([, , re]) => re.test(name)).map(([key]) => key) : [];
  }
  // High-signal parameter names, with the lanes that usually test them.
  const PARAM_SIGNALS = [
    ['redirect', 'Redirects', ['open-redirect'], /^(redirect|redirect_?uri|redirect_?url|redir|return|return_?to|return_?url|returnurl|next|next_?url|continue|dest|destination|goto|go|target|rurl|back|back_?url|from|to|out|success_?url|cancel_?url|callback_?url|forward|login_?redirect|ret)$/],
    ['fetch', 'Server fetch (SSRF)', ['ssrf'], /^(url|uri|link|href|src|source|image|img|image_?url|avatar|avatar_?url|icon|feed|rss|webhook|webhook_?url|host|hostname|domain|proxy|endpoint|fetch|file_?url|remote|site|server|resource|preview|import|import_?url|pdf|xml)$/],
    ['file', 'Files and paths', ['lfi'], /^(file|filename|file_?name|path|filepath|file_?path|dir|directory|folder|document|doc|template|tpl|include|inc|page|load|download|attachment|view|layout|locale_?file|log)$/],
    ['object', 'Object IDs (IDOR)', ['idor', 'access-control'], /^(id|ids|uid|uuid|guid|user|user_?id|userid|account|account_?id|org|org_?id|organization_?id|team|team_?id|project|project_?id|order|order_?id|invoice|invoice_?id|tenant|tenant_?id|workspace|workspace_?id|member|member_?id|customer|customer_?id|profile|profile_?id|doc_?id|file_?id|item_?id|group_?id|role|role_?id|owner|owner_?id)$|^(?!(client|session|request|trace|correlation|tracking|device|visitor|anon|anonymous|install|ga|gclid|fbclid|msclk)_?id$).+_id$/],
    ['token', 'Tokens and auth', ['access-control'], /^(token|access_?token|id_?token|refresh_?token|code|auth_?code|state|nonce|key|api_?key|apikey|secret|client_?secret|session|sid|jwt|auth|password|pass|pwd|otp|client_?id|session_?id|sig|signature|hash|hmac|ticket|saml_?response|samlrequest|samlresponse|assertion|reset_?token|invite|invite_?code|magic|login_?token)$/],
    ['injection', 'Search and injection', ['xss', 'sqli', 'ssti'], /^(q|query|search|s|keyword|keywords|term|filter|filters|sort|sort_?by|order_?by|orderby|column|field|fields|where|lang|locale|format|callback|jsonp|cmd|exec|command|expr|expression|message|msg|text|title|name|comment|content|html|body|description|email)$/],
    ['debug', 'Debug and flags', [], /^(debug|test|testing|admin|is_?admin|preview|env|environment|mode|feature|features|flag|flags|beta|internal|verbose|trace|dev|staff|role)$/],
  ];
  function paramSignal(key) {
    const name = String(key || '').toLowerCase().replace(/\[\]$/, '');
    const hit = PARAM_SIGNALS.find(([, , , re]) => re.test(name));
    return hit ? {key: hit[0], label: hit[1], lanes: hit[2]} : null;
  }
  // What the hunting lenses on JS were after, by name.
  const LENS_GROUPS = [['xss', 'XSS', /xss|dom|sink|html|markdown/], ['auth', 'Auth / ATO', /auth|ato|passport|login|session|oauth|sso/],
    ['endpoints', 'Endpoints and surface', /endpoint|rpc|surface|route|map|literal|request|inventory|api/], ['fetch', 'Upload / fetch', /upload|fetch|ssrf/],
    ['postmessage', 'postMessage', /postmessage|message|bridge/], ['logic', 'Logic', /logic|economy|anomal|behavior|payment/]];
  const lensGroup = lens => (LENS_GROUPS.find(([, , re]) => re.test(String(lens || '').toLowerCase())) || ['other', 'Other'])[1];
  // Overview chips: which programs to keep.
  const PROGRAM_CHIPS = [['js', 'Has JS'], ['unworked', 'Not worked yet'], ['findings', 'Has findings'], ['active', 'Active 7 d']];
  function keepProgram(row, chips, now = Date.now() / 1000) {
    for (const chip of chips) {
      if (chip === 'js' && !(num(row.js_files) > 0)) return false;
      if (chip === 'unworked' && programDepth(row) > 1) return false;
      if (chip === 'findings' && !(row.findings > 0)) return false;
      if (chip === 'active' && !(typeof row.last_activity === 'number' && now - row.last_activity < 7 * 86400)) return false;
    }
    return true;
  }
  // Program view chips: which hosts to keep.
  const HOST_CHIPS = [['signal', 'High-signal names'], ['untested', 'Untested'], ['under', 'Under-tested'], ['js', 'Has JS'], ['findings', 'Has findings']];
  function keepHost(row, chips) {
    for (const chip of chips) {
      if (chip === 'signal' && !hostSignals(row.host).length) return false;
      if (chip === 'untested' && hostDepth(row) >= 2) return false;
      if (chip === 'under' && !row.under_tested) return false;
      if (chip === 'js' && !((row.js_files || 0) + (row.js_page_files || 0) > 0)) return false;
      if (chip === 'findings' && !(row.findings > 0)) return false;
    }
    return true;
  }
  // Keep the heaviest tiles; the rest become one "other" entry carrying their count and total weight.
  function foldTiles(items, limit = TILE_LIMIT, all = false) {
    const sized = items.filter(i => i.weight > 0).sort((a, b) => b.weight - a.weight);
    if (all || sized.length <= limit) return {tiles: sized, rest: null};
    const rest = sized.slice(limit - 1);
    return {tiles: sized.slice(0, limit - 1), rest: {count: rest.length, weight: rest.reduce((t, i) => t + i.weight, 0) / Math.max(1, Math.sqrt(rest.length))}};
  }
  const SIZE_WORDS = {urls: 'URLs', routes: 'routes', js: 'JS bytes', hosts: 'hosts'};
  const PROGRAM_SIZES = {urls: 'URLs', routes: 'Routes', js: 'JS bytes', hosts: 'Hosts'};
  const HOST_SIZES = {urls: 'URLs', routes: 'Routes', js: 'JS bytes'};
  const programValue = (row, size) => size === 'js' ? num(row.js_bytes) : size === 'hosts' ? num(row.hosts) : size === 'routes' ? num(row.routes) : num(row.in_scope_urls) ?? num(row.urls);
  const hostValue = (row, size) => size === 'js' ? (row.js_bytes || row.js_page_bytes || 0) : size === 'routes' ? row.routes : row.urls;
  // params.txt last written well before urls.txt, and far smaller than the URL index's parameter names: a stale list.
  function staleParams(aggregates, parameters) {
    const p = aggregates?.['params.txt'], u = aggregates?.['urls.txt'];
    if (!p || !u || typeof p.modified !== 'number' || typeof u.modified !== 'number') return null;
    const lag = u.modified - p.modified;
    const indexed = num(parameters);
    if (lag < 86400 || (indexed != null && num(p) >= indexed)) return null;
    return {days: Math.round(lag / 86400), lines: num(p), indexed};
  }
  const helpers = {squarify, weight, isStaticPath, foldTiles, TILE_LIMIT, programDepth, hostDepth, hostSignals, paramSignal, lensGroup, keepProgram, keepHost, staleParams,
    PROGRAM_DEPTH, HOST_DEPTH, PROGRAM_CHIPS, HOST_CHIPS, PROGRAM_SIZES, HOST_SIZES, HOST_SIGNALS, PARAM_SIGNALS};
  if (typeof module === 'object' && module.exports) { module.exports = helpers; return; }

  // ---- DOM -----------------------------------------------------------------
  const W = 1000;
  const drawer = {host: '', key: '', data: null, error: '', loading: false, seq: 0, el: null, returnFocus: null};
  const chipList = value => String(value || '').split(',').filter(Boolean);

  function mapHtml(api, items, {label, height, kind, all, allAttr}) {
    const H = Math.round(W * height);
    const {tiles: shown, rest} = foldTiles(items, TILE_LIMIT, all);
    if (!shown.length) return `<div class="rm-map rm-empty" style="aspect-ratio:${W}/${H}"><p class="hint">Nothing to map with these filters.</p></div>`;
    if (rest) shown.push({weight: rest.weight, rest: true, name: `+${rest.count} smaller`, tip: `${rest.count} smaller ${kind}: show them all`});
    const rects = squarify(shown.map(i => i.weight), 0, 0, W, H);
    const tiles = shown.map((item, index) => {
      const r = rects[index];
      const area = (r.w / W) * (r.h / H);
      const size = area > 0.02 && r.w > 70 && r.h > 34 ? 'lg' : area > 0.006 && r.w > 48 && r.h > 26 ? 'md' : 'sm';
      const style = `left:${(100 * r.x / W).toFixed(3)}%;top:${(100 * r.y / H).toFixed(3)}%;width:${(100 * r.w / W).toFixed(3)}%;height:${(100 * r.h / H).toFixed(3)}%`;
      if (item.rest) return `<button type="button" class="rm-tile rm-rest rm-${size}" ${allAttr} style="${style}" aria-label="${api.esc(item.tip)}" data-tip="${api.esc(item.tip)}"><span class="rm-name">${api.esc(item.name)}</span></button>`;
      const star = item.findings ? `<span class="rm-star" aria-hidden="true">★${item.findings > 1 ? api.esc(item.findings) : ''}</span>` : '';
      const tag = item.href ? 'a' : 'button';
      const attrs = item.href ? `href="${api.esc(item.href)}"` : 'type="button"';
      return `<${tag} class="rm-tile rm-${size}" data-depth="${item.depth}"${item.oos ? ' data-oos' : ''} ${attrs} ${item.data} style="${style}" aria-label="${api.esc(item.aria)}" data-tip="${api.esc(item.tip)}">
        <span class="rm-name">${api.esc(item.name)}</span>${size !== 'sm' ? `<span class="rm-val">${item.valueHtml}</span>` : ''}${star}</${tag}>`;
    }).join('');
    const less = all && items.filter(i => i.weight > 0).length > TILE_LIMIT ? `<button type="button" class="button sm ghost rm-less" ${allAttr}>Fold the smallest ${api.esc(kind)}</button>` : '';
    return `<div class="rm-map" style="aspect-ratio:${W}/${H}" role="group" aria-label="${api.esc(label)}" data-rm-map="${kind}">${tiles}</div>${less}`;
  }
  function legendHtml(api, names, rule, extra = '') {
    return `<div class="rm-legend" aria-label="Legend">${names.map((name, i) => `<span class="rm-key"><span class="rm-swatch" data-depth="${i}" aria-hidden="true"></span>${api.esc(name)}</span>`).join('')}
      ${extra}<span class="rm-key"><span class="rm-star" aria-hidden="true">★</span>findings</span><span class="hint rm-rule" data-tip="${api.esc(rule)}">${api.icon('info-circle')} How this is decided</span></div>`;
  }
  const chipsHtml = (api, chips, active, attr) => chips.map(([key, label]) =>
    `<button type="button" class="rm-chip" ${attr}="${api.esc(key)}" aria-pressed="${active.includes(key)}">${active.includes(key) ? api.icon('check') : ''}${api.esc(label)}</button>`).join('');
  const sizeHtml = (api, sizes, current, attr) => `<span class="rm-seg" role="group" aria-label="Tile size">${Object.entries(sizes).map(([key, label]) =>
    `<button type="button" ${attr}="${api.esc(key)}" aria-pressed="${key === current}">${api.esc(label)}</button>`).join('')}</span>`;
  const bar = (fraction, cls = '') => `<span class="rm-meter ${cls}" aria-hidden="true"><span style="width:${Math.max(0, Math.min(100, 100 * (fraction || 0))).toFixed(1)}%"></span></span>`;
  const pct = (part, whole) => whole ? `${Math.round(100 * part / whole)}%` : '—';

  // ---- overview ------------------------------------------------------------
  function overviewFilterRow(api) {
    const s = api.state, chips = chipList(s.mf);
    return `<div class="rm-filters">${chipsHtml(api, PROGRAM_CHIPS, chips, 'data-rm-mf')}<span class="rm-spacer"></span><span class="hint">Tile size</span>${sizeHtml(api, PROGRAM_SIZES, s.mk, 'data-rm-mk')}<span class="hint rm-kbd"><kbd>/</kbd> filter</span></div>`;
  }
  function overviewHtml(api, rows) {
    const s = api.state;
    const items = rows.map(r => {
      const value = programValue(r, s.mk);
      const depth = programDepth(r);
      const js = num(r.js_files), urls = num(r.urls);
      const tip = `${r.program} · ${PROGRAM_DEPTH[depth]} · ${urls == null ? 'no URL index' : `${api.fmtNum(urls)} URLs`}, ${api.fmtNum(num(r.hosts))} hosts, ${js ? `${api.fmtNum(js)} JS files (${api.fmtBytes(num(r.js_bytes))})` : 'no JS library'}, ${api.fmtNum(num(r.test_runs) || 0)} test runs, ${api.fmtNum(num(r.coverage_questions) || 0)} coverage questions${r.findings ? `, ${r.findings} findings` : ''}`;
      return {weight: weight(value), depth, findings: r.findings || 0, name: r.program, href: api.href({p: r.id, lane: r.lane}),
        valueHtml: api.esc(s.mk === 'js' ? api.fmtBytes(value) : `${approxOf(s.mk === 'urls' ? (r.in_scope_urls ?? r.urls) : s.mk === 'routes' ? r.routes : r.hosts) ? '≈' : ''}${api.fmtNum(value)}`),
        data: `data-rm-program="${api.esc(r.id)}"`, aria: tip, tip};
    });
    const missing = items.filter(i => !i.weight).length;
    const rule = 'Untouched: no test runs and no coverage questions. Touched: some. Tested: 20+ test runs or a bounded review. Deep: 200+ test runs or 25+ bounded reviews. Tile area grows with the log of the size metric; the number on the tile is the real value.';
    return `<section class="panel panel-pad rm-panel" aria-label="Program map">
      <div class="blockhead"><div><h2>Program map</h2><p class="hint">Every web program, sized by its ${api.esc(SIZE_WORDS[s.mk])} and shaded by how deeply it has been worked. Select a program to see its hosts.</p></div></div>
      ${overviewFilterRow(api)}
      ${mapHtml(api, items, {label: 'Programs by surface and depth', height: 0.42, kind: 'programs', all: chipList(s.mf).includes('tiles'), allAttr: 'data-rm-mtiles'})}
      ${legendHtml(api, PROGRAM_DEPTH, rule)}
      ${missing ? `<p class="hint">${missing} program${missing === 1 ? '' : 's'} with no ${api.esc(SIZE_WORDS[s.mk])} recorded ${missing === 1 ? 'is' : 'are'} only in the table below.</p>` : ''}
    </section>${jsPanelHtml(api, rows)}`;
  }
  function kindsBar(api, kinds, total) {
    if (!kinds || !total) return '<span class="muted">—</span>';
    const groups = {js: 0, mjs: 0, other: 0};
    for (const [kind, v] of Object.entries(kinds)) groups[kind === 'js' ? 'js' : kind === 'mjs' ? 'mjs' : 'other'] += v.files || 0;
    const parts = Object.entries(groups).filter(([, n]) => n > 0);
    const tip = parts.map(([k, n]) => `${k === 'other' ? 'other' : '.' + k} ${n}`).join(' · ');
    return `<span class="rm-kinds" data-tip="${api.esc(tip)}" aria-label="${api.esc(`File kinds: ${tip}`)}">${parts.map(([k, n]) => `<span data-kind="${k}" style="flex-grow:${n}"></span>`).join('')}</span>`;
  }
  function jsPanelHtml(api, rows) {
    const withJs = rows.filter(r => num(r.js_files) > 0).sort((a, b) => (num(b.js_bytes) || 0) - (num(a.js_bytes) || 0));
    if (!withJs.length) return '';
    const s = api.state;
    const all = s.mf.includes('alljs');
    const list = all ? withJs : withJs.slice(0, 15);
    const maxBytes = Math.max(1, ...withJs.map(r => num(r.js_bytes) || 0));
    const totals = withJs.reduce((t, r) => { const d = r.js_depth || {}; t.files += num(r.js_files) || 0; t.bytes += num(r.js_bytes) || 0; t.swept += d.swept || 0; t.deep += d.deep || 0; t.mjs += (r.js_kinds?.mjs?.files || 0); t.modules += r.js_modules?.files || 0; return t; }, {files: 0, bytes: 0, swept: 0, deep: 0, mjs: 0, modules: 0});
    const body = list.map(r => {
      const d = r.js_depth || {}, files = num(r.js_files) || 0;
      const lenses = (r.js_lenses || []).filter(l => l.lens !== '(no lens)').slice(0, 4);
      return `<li class="rm-js-row"><a class="rm-js-name" href="${api.esc(api.href({p: r.id, lane: r.lane}))}" data-rm-js-program="${api.esc(r.id)}">${api.esc(r.program)}</a>
        <span class="rm-js-bytes" data-tip="${api.esc(`${api.fmtNum(files)} files · ${api.fmtBytes(num(r.js_bytes))}`)}">${bar((num(r.js_bytes) || 0) / maxBytes, 'rm-meter-mag')}<span class="num">${api.esc(api.fmtBytes(num(r.js_bytes)))}</span><span class="hint num">${api.esc(api.fmtNum(files))} files</span></span>
        <span class="rm-js-kind">${kindsBar(api, r.js_kinds, files)}<span class="hint" data-tip="Files with import statements or dynamic import()">${r.js_kinds?.mjs ? `${api.esc(api.fmtNum(r.js_kinds.mjs.files))} .mjs` : 'no .mjs'} · ${api.esc(api.fmtNum(r.js_modules?.files || 0))} use imports</span></span>
        <span class="rm-js-depth" data-tip="${api.esc(`pulled ${d.pulled || 0} · chunked ${d.chunked || 0} · packetized ${d.packetized || 0} · swept ${d.swept || 0} · deep reviewed ${d.deep || 0}`)}">${bar(files ? (d.swept || 0) / files : 0, 'rm-meter-depth')}<span class="num">${api.esc(pct(d.swept || 0, files))}</span><span class="hint">swept${d.deep ? ` · ${api.esc(d.deep)} deep` : ''}</span></span>
        <span class="rm-js-lenses">${lenses.length ? lenses.map(l => `<span class="badge outline" data-tip="${api.esc(`${l.lens}: ${l.files} files${l.deep ? `, ${l.deep} deep` : ''}`)}">${api.esc(l.lens)}</span>`).join('') : '<span class="hint">nothing hunted yet</span>'}</span></li>`;
    }).join('');
    return `<section class="panel panel-pad rm-panel" aria-label="JavaScript by program" id="rm-js-panel">
      <div class="blockhead"><div><h2>JavaScript by program</h2><p class="hint">${api.esc(api.fmtNum(totals.files))} files, ${api.esc(api.fmtBytes(totals.bytes))} in ${withJs.length} programs; ${api.esc(api.fmtNum(totals.mjs))} .mjs, ${api.esc(api.fmtNum(totals.modules))} use imports (ES modules or dynamic import()). ${api.esc(pct(totals.swept, totals.files))} of files have been swept by a hunting lens, ${api.esc(api.fmtNum(totals.deep))} deep reviewed.</p></div>
        <span class="rm-legend rm-kind-legend"><span class="rm-key"><span class="rm-swatch" data-kind="js"></span>.js</span><span class="rm-key"><span class="rm-swatch" data-kind="mjs"></span>.mjs</span><span class="rm-key"><span class="rm-swatch" data-kind="other"></span>other / none</span></span></div>
      <div class="rm-js-head" aria-hidden="true"><span>Program</span><span>JS bytes</span><span>Kind</span><span>Swept by a lens</span><span>Hunted for (lenses)</span></div>
      <ul class="rm-js-list">${body}</ul>
      ${withJs.length > 15 ? `<button type="button" class="button sm ghost" data-rm-alljs>${all ? 'Show top 15' : `Show all ${withJs.length}`}</button>` : ''}
    </section>`;
  }

  // ---- program ---------------------------------------------------------------
  function programHtml(api, d) {
    const s = api.state;
    const rows = (d.hosts?.rows || []);
    const chips = chipList(s.hf);
    const q = String(s.hq || '').toLowerCase();
    const shown = rows.filter(r => (s.oos || r.scope?.state !== 'out') && (!q || String(r.host).toLowerCase().includes(q)) && keepHost(r, chips.filter(c => c !== 'tiles')));
    const items = shown.map(r => {
      const value = hostValue(r, s.hk);
      const depth = hostDepth(r);
      const signals = hostSignals(r.host).map(k => HOST_SIGNALS.find(h => h[0] === k)[1]);
      const urls = r.urls == null ? 'no URLs indexed' : `${r.urls_at_least ? 'at least ' : r.urls_exact === false ? '≈' : ''}${api.fmtNum(r.urls)} URLs`;
      const tip = `${r.host} · ${r.scope?.state === 'out' ? 'out of scope · ' : ''}${HOST_DEPTH[depth]} · ${urls}${r.routes != null ? `, ${r.routes_exact ? '' : '≥'}${api.fmtNum(r.routes)} routes` : ''}, ${api.fmtNum(r.test_runs || 0)} test runs, ${r.coverage_questions || 0} questions (${r.coverage_reviewed || 0} bounded)${r.js_files ? `, ${r.js_files} JS files served` : ''}${r.js_page_files ? `, ${r.js_page_files} loaded by its pages` : ''}${r.findings ? `, ${r.findings} findings` : ''}${signals.length ? ` · ${signals.join(', ')}` : ''}`;
      const valueHtml = s.hk === 'js' ? api.esc(api.fmtBytes(value)) : value == null ? '—'
        : api.esc(`${r.urls_at_least && s.hk === 'urls' ? '≥' : ''}${api.fmtNum(value)}${s.hk === 'routes' && !r.routes_exact ? '+' : ''}`);
      return {weight: weight(value), depth: r.scope?.state === 'out' ? 'oos' : depth, oos: r.scope?.state === 'out', findings: r.findings || 0,
        name: r.host, valueHtml, data: `data-rm-host="${api.esc(r.host)}"${r.unsafe_chars ? ' data-rm-unsafe' : ''}`, aria: `${tip}. Open host details.`, tip};
    });
    const unsized = items.filter(i => !i.weight).length;
    const rule = 'Untouched: nothing recorded. Mapped: coverage questions or URL observations, no test runs. Tested: at least one test run. Bounded: at least one bounded coverage review. Out of scope: gray. Tile area grows with the log of the size metric.';
    const funnel = depthFunnel(api, rows.filter(r => r.scope?.state !== 'out'));
    const notes = dataNotes(api, d);
    return `<section class="panel panel-pad rm-panel" aria-label="Host map" id="rm-hosts">
      <div class="blockhead"><div><h2>Host map</h2><p class="hint">Each host sized by its ${api.esc(SIZE_WORDS[s.hk])}, shaded by how deeply it has been worked. Select a host for what was tested, found and loaded there.</p></div></div>
      <div class="rm-filters"><div class="input-icon rm-search">${api.icon('search')}<input id="rm-host-q" type="search" placeholder="Filter hosts" aria-label="Filter hosts" value="${api.esc(s.hq)}" autocomplete="off"></div>
        ${chipsHtml(api, HOST_CHIPS, chips, 'data-rm-hf')}<button type="button" class="rm-chip" data-rm-oos aria-pressed="${!!s.oos}">${s.oos ? api.icon('check') : ''}Out of scope</button>
        <span class="rm-spacer"></span><span class="hint">Tile size</span>${sizeHtml(api, HOST_SIZES, s.hk, 'data-rm-hk')}<span class="hint rm-kbd"><kbd>/</kbd> filter</span></div>
      ${mapHtml(api, items, {label: 'Hosts by surface and depth', height: 0.4, kind: 'hosts', all: chips.includes('tiles'), allAttr: 'data-rm-htiles'})}
      ${legendHtml(api, HOST_DEPTH, rule, '<span class="rm-key"><span class="rm-swatch" data-depth="oos" aria-hidden="true"></span>Out of scope</span>')}
      <p class="hint">${shown.length} of ${rows.length} hosts${d.hosts?.truncated ? ` (the busiest ${rows.length} of ${d.hosts.total})` : ''}${unsized ? `; ${unsized} without ${api.esc(SIZE_WORDS[s.hk])} are listed in the Hosts table only` : ''}.</p>
      ${funnel}
    </section>
    ${notes}
    <div class="rm-split">${jsGlanceHtml(api, d)}${signalHtml(api, d, rows)}</div>
    ${hotHtml(api, d)}`;
  }
  function depthFunnel(api, rows) {
    const steps = [['Hosts', rows.length], ['With URLs', rows.filter(r => (r.urls || 0) > 0).length], ['Mapped (questions)', rows.filter(r => hostDepth(r) >= 1).length],
      ['Tested', rows.filter(r => hostDepth(r) >= 2).length], ['Bounded review', rows.filter(r => hostDepth(r) >= 3).length], ['With findings', rows.filter(r => r.findings > 0).length]];
    const max = Math.max(1, steps[0][1]);
    return `<ul class="rm-funnel" aria-label="Host depth funnel">${steps.map(([label, n], i) => `<li data-step="${i}"><span class="rm-funnel-n">${api.esc(api.fmtNum(n))}</span><span class="rm-funnel-label">${api.esc(label)}</span>${bar(n / max, 'rm-meter-depth')}</li>`).join('')}</ul>`;
  }
  function dataNotes(api, d) {
    const url = d.sources?.url_index?.result, agg = d.sources?.aggregates?.result?.files;
    const notes = [];
    const stale = staleParams(agg, url?.parameters);
    if (stale) notes.push(`<li>${api.icon('exclamation-triangle')} <strong>params.txt is stale.</strong> It was last written ${stale.days} days before urls.txt and has ${api.esc(api.fmtNum(stale.lines))} lines, while the URL index has ${api.esc(api.fmtNum(stale.indexed))} parameter names. Trust the index's parameters (High-signal parameters below); the recon aggregator is not rewriting params.txt.</li>`);
    const capped = (d.hosts?.rows || []).filter(r => r.urls_at_least).length;
    if (capped) notes.push(`<li>${api.icon('info-circle')} ${capped} host${capped === 1 ? ' has' : 's have'} more URLs than the Board counts exactly (shown as ≥). Routes are what matter there: thousands of URLs can be one page with varying parameters.</li>`);
    const noOwnJs = (d.hosts?.rows || []).filter(r => !r.js_files && (r.urls || 0) >= 50 && r.scope?.state !== 'out').length;
    if (d.sources?.js?.state === 'ready' && noOwnJs) notes.push(`<li>${api.icon('info-circle')} ${noOwnJs} host${noOwnJs === 1 ? '' : 's'} with 50+ URLs ha${noOwnJs === 1 ? 's' : 've'} no JS in the library. JS is counted by the host it is served from and by the pages that loaded it; "none" means nothing was pulled from or for that host, not that it has no JS.</li>`);
    return notes.length ? `<section class="panel panel-pad rm-notes" aria-label="Data notes"><h2>Data notes</h2><ul>${notes.join('')}</ul></section>` : '';
  }
  function jsGlanceHtml(api, d) {
    const j = d.sources?.js?.result, p = j?.profile;
    if (!p) return `<section class="panel panel-pad rm-panel" aria-label="JavaScript at a glance"><h2>JavaScript at a glance</h2><p class="hint">${d.sources?.js?.state === 'missing' ? 'No JS library for this lane.' : 'Computing…'}</p></section>`;
    const files = p.depth?.pulled || 0;
    const kinds = Object.entries(p.kinds || {}).sort((a, b) => b[1].files - a[1].files);
    const kmax = Math.max(1, ...kinds.map(([, v]) => v.files));
    const stages = [['Pulled', p.depth.pulled], ['Chunked', p.depth.chunked], ['Packetized', p.depth.packetized], ['Swept by a lens', p.depth.swept], ['Deep reviewed', p.depth.deep]];
    const lenses = (p.lenses || []).slice(0, 10), lmax = Math.max(1, ...lenses.map(l => l.files));
    const label = k => k === 'none' ? 'no extension' : k === 'unknown' ? 'URL unknown' : k === 'other' ? 'other' : '.' + k;
    return `<section class="panel panel-pad rm-panel" aria-label="JavaScript at a glance" id="rm-js">
      <h2>JavaScript at a glance</h2><p class="hint">${api.esc(api.fmtNum(files))} files, ${api.esc(api.fmtBytes(num(j.bytes)))}. ${api.esc(api.fmtNum(p.modules?.files || 0))} use imports (ES modules or dynamic import()).</p>
      <h3>What kind</h3><ul class="rm-bars">${kinds.map(([k, v]) => `<li><span>${api.esc(label(k))}</span>${bar(v.files / kmax, 'rm-meter-mag')}<span class="num">${api.esc(api.fmtNum(v.files))}</span><span class="hint num">${api.esc(api.fmtBytes(v.bytes))}</span></li>`).join('')}</ul>
      <h3>How far it has been worked</h3><ul class="rm-bars rm-stages">${stages.map(([label, n], i) => `<li data-step="${i}"><span>${api.esc(label)}</span>${bar(files ? n / files : 0, 'rm-meter-depth')}<span class="num">${api.esc(api.fmtNum(n || 0))}</span><span class="hint num">${api.esc(pct(n || 0, files))}</span></li>`).join('')}</ul>
      <h3>What it was hunted for</h3>${lenses.length ? `<ul class="rm-bars">${lenses.map(l => `<li><span data-tip="${api.esc(lensGroup(l.lens))}">${api.esc(l.lens)}</span>${bar(l.files / lmax, 'rm-meter-mag')}<span class="num">${api.esc(l.files)}</span><span class="hint">${l.deep ? `${api.esc(l.deep)} deep` : ''}${l.open ? ` · ${api.esc(l.open)} open` : ''}</span></li>`).join('')}</ul>` : '<p class="hint">No JS observations yet: nothing has been hunted in this JS.</p>'}
    </section>`;
  }
  function signalHtml(api, d, hosts) {
    const detail = d.sources?.url_index?.result?.detail;
    const keys = detail?.param_keys || [];
    const hints = new Map((detail?.untested_params || []).map(p => [p.param_key, p]));
    const groups = new Map(PARAM_SIGNALS.map(([key, label, lanes]) => [key, {label, lanes, keys: []}]));
    for (const k of keys) { const sig = paramSignal(k.key); if (sig) groups.get(sig.key).keys.push(k); }
    const paramRows = [...groups.values()].filter(g => g.keys.length).map(g => {
      const chips = g.keys.slice(0, 24).map(k => {
        const untested = g.lanes.filter(l => !(k.tested_lanes || []).includes(l));
        const hint = hints.get(k.key);
        const state = !g.lanes.length ? '' : untested.length ? 'open' : 'done';
        const tip = `${k.key}: ${(k.tested_lanes || []).length ? `tested in ${k.tested_lanes.join(', ')}` : 'no test runs'}${untested.length && g.lanes.length ? `; not yet in ${untested.join(', ')}` : ''}${hint ? ` · ${hint.observations}${hint.observations_capped ? '+' : ''} observations` : ''}`;
        const href = k.unsafe_chars ? null : api.urlsHref({param: k.key, params: true});
        const inner = `${state === 'done' ? api.icon('check') : state === 'open' ? api.icon('circle-o') : ''}<span>${api.esc(k.key)}</span>`;
        return href ? `<a class="rm-param" data-state="${state}" href="${api.esc(href)}" data-ri-urls data-tip="${api.esc(tip)}" aria-label="${api.esc(tip)}. Show its URLs.">${inner}</a>` : `<span class="rm-param" data-state="${state}" data-tip="${api.esc(tip)}">${inner}</span>`;
      }).join('');
      const open = g.keys.filter(k => g.lanes.some(l => !(k.tested_lanes || []).includes(l))).length;
      return `<li><div class="rm-signal-head"><strong>${api.esc(g.label)}</strong><span class="hint">${g.keys.length} name${g.keys.length === 1 ? '' : 's'}${g.lanes.length ? ` · ${open} not tested in ${api.esc(g.lanes.join(' / '))}` : ''}</span></div><div class="rm-params">${chips}${g.keys.length > 24 ? `<span class="hint">+${g.keys.length - 24} more</span>` : ''}</div></li>`;
    }).join('');
    const hostGroups = HOST_SIGNALS.map(([key, label]) => [label, hosts.filter(r => r.scope?.state !== 'out' && hostSignals(r.host).includes(key))]).filter(([, list]) => list.length);
    const hostRows = hostGroups.map(([label, list]) => `<li><div class="rm-signal-head"><strong>${api.esc(label)}</strong><span class="hint">${list.length} host${list.length === 1 ? '' : 's'} · ${list.filter(r => hostDepth(r) < 2).length} untested</span></div><div class="rm-params">${list.slice(0, 12).map(r =>
      `<button type="button" class="rm-param" data-state="${hostDepth(r) >= 2 ? 'done' : 'open'}" data-rm-host="${api.esc(r.host)}"${r.unsafe_chars ? ' data-rm-unsafe' : ''} data-tip="${api.esc(`${HOST_DEPTH[hostDepth(r)]} · ${r.urls == null ? 'no URLs' : api.fmtNum(r.urls) + ' URLs'}${r.routes != null ? ', ' + api.fmtNum(r.routes) + ' routes' : ''}`)}">${hostDepth(r) >= 2 ? api.icon('check') : api.icon('circle-o')}<span>${api.esc(r.host)}</span></button>`).join('')}${list.length > 12 ? `<span class="hint">+${list.length - 12} more</span>` : ''}</div></li>`).join('');
    return `<section class="panel panel-pad rm-panel" aria-label="High-signal surface" id="rm-signal">
      <h2>High-signal surface</h2><p class="hint">Parameter names and host names that usually lead somewhere, from the URL index. ${api.icon('circle-o')} not yet tested in the lane that fits; ${api.icon('check')} tested there. A parameter opens its URLs; a host opens its details.</p>
      ${detail?.param_keys_partial ? '<p class="hint">More than 5,000 tested lane and parameter pairs: a few ✓ marks may be missing here (Hunt next re-checks each one).</p>' : ''}
      <h3>Parameter names</h3>${paramRows ? `<ul class="rm-signals">${paramRows}</ul>` : `<p class="hint">${keys.length ? 'No parameter names match a high-signal pattern.' : 'No parameter names in the URL index yet.'}</p>`}
      <h3>Host names</h3>${hostRows ? `<ul class="rm-signals">${hostRows}</ul>` : '<p class="hint">No host names match a high-signal pattern.</p>'}
    </section>`;
  }
  const SIGNAL_LABELS = {secret_hints: 'secrets', sinks: 'sinks', sink_sites: 'sink sites', graphql_operations: 'GraphQL ops', in_scope_endpoints: 'in-scope endpoints',
    endpoints: 'endpoints', route_hints: 'routes', flow_hints: 'flows', params: 'params', sources: 'sources'};
  const signalChips = (api, signals) => Object.entries(SIGNAL_LABELS).filter(([k]) => signals?.[k]).slice(0, 6)
    .map(([k, label]) => `<span class="rm-sig${k === 'secret_hints' || k === 'sinks' ? ' rm-sig-strong' : ''}">${api.esc(api.fmtNum(signals[k]))} ${api.esc(label)}</span>`).join('');
  function hotHtml(api, d) {
    const p = d.sources?.js?.result?.profile;
    const hot = p?.hot || [];
    if (!hot.length) return '';
    const rows = hot.slice(0, 20).map(f => `<tr><td class="ri-url">${f.js_url ? api.ext(f.js_url, null, f.unsafe_chars) : `<span class="ri-mono">${api.esc(String(f.sha256 || '').slice(0, 16))}</span>`}</td>
      <td>${f.host ? `<button type="button" class="link-button" data-rm-host="${api.esc(f.host)}"${f.unsafe_chars ? ' data-rm-unsafe' : ''}>${api.esc(f.host)}</button>` : ''}</td>
      <td class="num">${api.esc(api.fmtBytes(f.bytes))}</td><td>${api.esc(f.kind === 'none' ? 'no ext.' : f.kind)}</td><td><span class="rm-sigs">${signalChips(api, f.signals)}</span></td><td>${api.esc(f.stage)}</td></tr>`).join('');
    return `<section class="panel panel-pad rm-panel" aria-label="Unreviewed JS with the most signals" id="rm-hot">
      <div class="blockhead"><div><h2>Unreviewed JS with the most signals</h2><p class="hint">${api.esc(api.fmtNum(p.unswept_with_signals || 0))} files with signals have no JS observation yet. Ranked by secrets ×5, sinks ×3, GraphQL ops and in-scope endpoints ×2, endpoints, routes and flows ×1. The link opens the file.</p></div></div>
      <div class="ri-scroll"><table class="ri-table"><thead><tr><th>JS file</th><th>Host</th><th class="num">Size</th><th>Kind</th><th>Signals</th><th>Stage</th></tr></thead><tbody>${rows}</tbody></table></div>
    </section>`;
  }

  // ---- host drawer -----------------------------------------------------------
  async function loadHost(api, host) {
    const mine = ++drawer.seq;
    drawer.loading = true; drawer.error = ''; paintDrawer(api);
    const d = api.program;
    const params = new URLSearchParams({family: 'web_bounty', program: api.programName(api.state.p), lane: api.state.lane || d?.lane || 'web', host});
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await fetch(`/api/recon/host?${params}`, {cache: 'no-store'});
        if (mine !== drawer.seq) return;
        if (response.status === 503 && attempt < 3) { await new Promise(r => setTimeout(r, 800)); continue; }
        if (!response.ok) throw new Error(String(response.status));
        drawer.data = await response.json();
        break;
      } catch {
        if (mine !== drawer.seq) return;
        drawer.error = 'Host details could not be loaded. Close and try again.';
        break;
      }
    }
    if (mine !== drawer.seq) return;
    drawer.loading = false;
    paintDrawer(api);
  }
  function syncDrawer(api) {
    const host = api.state.p ? api.state.host : '';
    const key = host ? `${api.state.p}|${api.state.lane}|${host}` : '';
    if (!drawer.el || !drawer.el.isConnected) {
      drawer.el = document.createElement('aside');
      drawer.el.className = 'rm-drawer';
      drawer.el.setAttribute('aria-label', 'Host details');
      drawer.el.tabIndex = -1;
      drawer.el.hidden = true;
      api.root.append(drawer.el);
      drawer.key = '';
    }
    if (key === drawer.key) return;
    drawer.key = key; drawer.host = host; drawer.data = null; drawer.painted = '';
    if (!host) { drawer.el.hidden = true; drawer.el.innerHTML = ''; drawer.seq++; return; }
    drawer.el.hidden = false;
    loadHost(api, host);
    requestAnimationFrame(() => drawer.el?.focus({preventScroll: true}));
  }
  function section(title, body, count) {
    return `<section class="rm-d-section"><h3>${title}${count != null ? ` <span class="count">${count}</span>` : ''}</h3>${body}</section>`;
  }
  // This host's JS from the program payload's host-level profile (recon_map.js_host_detail, client side), so a
  // drawer opened while the profile computes fills in when the view's own polling brings it.
  function jsFromProgram(program, host) {
    const p = program?.sources?.js?.result?.profile;
    if (!p || !p.hosts) return null;
    const want = String(host).toLowerCase(), same = h => String(h?.host || '').toLowerCase() === want;
    const files = Object.entries(p.files_by_host || {}).find(([k]) => String(k).toLowerCase() === want)?.[1] || [];
    return {served: p.hosts.find(same) || null, pages: (p.page_hosts || []).find(same) || null, files};
  }
  // What a painted drawer showed: data, whether the program was there, whether JS was. Repaint when it changes.
  const paintKey = (api, d) => d ? [drawer.seq, !!api.program, !!(d.js || jsFromProgram(api.program, drawer.host))].join('|') : '';
  function paintDrawer(api) {
    const el = drawer.el; if (!el || !drawer.host) return;
    const host = drawer.host, d = drawer.data, u = d?.url_index || {}, b = d?.board || {}, js = d?.js || jsFromProgram(api.program, host);
    const row = (api.program?.hosts?.rows || []).find(r => r.host === host) || {};
    const unsafe = !!(d?.unsafe_chars || row.unsafe_chars);
    const base = unsafe ? null : api.safeHttpUrl(`https://${host}/`);
    const scope = d?.scope || row.scope;
    const scopeText = !scope ? '' : scope.state === 'out' ? `<span class="badge outline ri-scope-out">Out of scope</span>` : scope.state === 'partial' ? `<span class="badge outline" data-tip="${api.esc(scope.reason || '')}">Partly in scope</span>` : scope.state === 'in' ? `<span class="badge success" data-tip="${api.esc(scope.rule || '')}">In scope</span>` : '';
    const stat = (label, value, tip) => `<div class="rm-d-stat"${tip ? ` data-tip="${api.esc(tip)}"` : ''}><strong>${value}</strong><span>${api.esc(label)}</span></div>`;
    const tests = u.tests || [];
    const runs = tests.reduce((n, t) => n + (t.runs || 0), 0);
    const gadgets = (b.map || []).filter(m => m.gadget);
    const head = `<div class="rm-d-head"><div><p class="hint">${api.esc(api.programName(api.state.p))} / ${api.esc(api.state.lane || '')}</p><h2>${base ? `<a href="${api.esc(base)}" target="_blank" rel="noopener noreferrer" data-tip="Open ${api.esc(host)} in a new tab">${api.esc(host)}${api.icon('external-link')}</a>` : api.esc(host)}</h2>${scopeText}</div>
      <button type="button" class="button sm ghost icon-only" data-rm-close aria-label="Close host details" title="Close (Esc)">${api.icon('times')}</button></div>`;
    if (!d) { el.innerHTML = `${head}<div class="rm-d-body">${drawer.error ? `<p class="ri-err" role="alert">${api.esc(drawer.error)}</p>` : '<div class="state">Loading host details…</div>'}</div>`; return; }
    const urlsText = u.urls == null ? '—' : `${u.urls_at_least ? '≥' : ''}${api.fmtNum(u.urls)}`;
    const stats = `<div class="rm-d-stats">${stat('URLs', api.esc(urlsText))}${stat('Routes', api.esc(u.routes == null ? '—' : `${api.fmtNum(u.routes)}${u.sample_complete === false ? '+' : ''}`), u.sample_complete === false ? `Distinct routes in the first ${api.fmtNum(u.sampled)} URLs` : 'Distinct routes')}${stat('With params', api.esc(u.param_urls == null ? '—' : api.fmtNum(u.param_urls)))}
      ${stat('Test runs', api.esc(api.fmtNum(runs)))}${stat('Questions', api.esc(`${b.coverage?.questions ?? '—'}`), b.coverage ? Object.entries(b.coverage.by_status || {}).map(([k, v]) => `${k} ${v}`).join(' · ') : '')}${stat('Findings', api.esc(String((b.findings || []).filter(f => !f.archived).length)))}${stat('Gadgets', api.esc(String(gadgets.length)))}</div>`;
    const urlsLink = unsafe ? '' : `<a class="button sm" href="${api.esc(api.urlsHref({host}))}" data-ri-urls>${api.icon('list')}<span>All URLs of this host</span></a>`;
    const routesNote = u.urls && u.routes && u.urls > 20 * u.routes ? `<p class="message warning rm-d-note">${api.icon('lightbulb-o')} ${api.esc(api.fmtNum(u.urls))} URLs but only ${api.esc(api.fmtNum(u.routes))} route${u.routes === 1 ? '' : 's'}: mostly one page with varying parameters. Test the parameters, not the URL count.</p>` : '';
    const pagePaths = (u.paths || []).filter(p => !isStaticPath(p.path)), assetPaths = (u.paths || []).filter(p => isStaticPath(p.path));
    const paths = pagePaths.slice(0, 15).map(p => {
      const href = base && !p.unsafe_chars ? api.safeHttpUrl(`https://${host}${String(p.path || '/').startsWith('/') ? '' : '/'}${p.path}`) : null;
      const count = p.unsafe_chars || unsafe ? `<span class="num">${api.esc(api.fmtNum(p.urls))}</span>`
        : `<a class="num ri-num-link" href="${api.esc(api.urlsHref({host, q: p.path}))}" data-ri-urls data-tip="Show these URLs">${api.esc(api.fmtNum(p.urls))}</a>`;
      return `<li><span class="ri-url">${href ? `<a class="ri-ext" href="${api.esc(href)}" target="_blank" rel="noopener noreferrer">${api.esc(p.path)}${api.icon('external-link')}</a>` : `<span class="ri-mono">${api.esc(p.path)}</span>`}</span>${count}</li>`;
    }).join('');
    const params = (u.params || []).map(p => {
      const sig = paramSignal(p.key);
      const inner = `<span>${api.esc(p.key)}</span><span class="hint">${api.esc(api.fmtNum(p.urls))}</span>`, tip = api.esc(`${p.key}: ${p.urls} URLs${sig ? ` · ${sig.label}` : ''}`);
      return p.unsafe_chars || unsafe ? `<span class="rm-param" data-state="${sig ? 'signal' : ''}" data-tip="${tip}">${inner}</span>`
        : `<a class="rm-param" data-state="${sig ? 'signal' : ''}" href="${api.esc(api.urlsHref({host, param: p.key, params: true}))}" data-ri-urls data-tip="${tip}">${inner}</a>`;
    }).join('');
    const testRows = tests.map(t => `<tr><td>${api.esc(t.lane)}</td><td>${api.esc(t.test_family || '—')}</td><td>${api.esc(t.status)}</td><td class="num">${api.esc(t.runs)}</td><td class="num">${api.esc(t.urls)}</td></tr>`).join('');
    const recent = (u.recent_tests || []).slice(0, 10).map(t => `<li><span class="badge outline">${api.esc(t.lane)}</span> <span class="badge">${api.esc(t.status)}</span> ${api.ext(t.url, null, t.unsafe_chars)}${t.param_key ? ` <span class="hint">param ${api.esc(t.param_key)}</span>` : ''}</li>`).join('');
    const cov = b.coverage;
    const covItems = (cov?.items || []).slice(0, 20).map(i => `<li><span class="badge outline">${api.esc(i.class_category || i.class_name || 'unclassified')}</span> <span class="badge">${api.esc(i.status)}</span> <span class="ri-mono">${api.esc(i.surface_key)}</span>${i.reason ? `<span class="ri-notes">${api.esc(i.reason)}</span>` : ''}</li>`).join('');
    const lane = api.state.lane || api.program?.lane;
    const findings = (b.findings || []).map(f => `<li><a href="${api.esc(api.boardHref({program: api.state.p, lane, section: 'findings', finding: f.fid}))}">${api.esc(f.fid)}</a> <span class="badge sev" data-sev="${api.esc(String(f.severity || 'unknown').toLowerCase())}">${api.esc(f.severity || '—')}</span> ${root.BoardUI.duplicateRiskBadge({...f, submission: {state: f.submission_key}}, {short: true})} ${api.esc(f.title)}${f.archived ? ' <span class="hint">(archived)</span>' : ''}</li>`).join('');
    const maps = (b.map || []).map(m => `<li>${m.gadget ? '<span class="badge accent">gadget</span> ' : ''}<a href="${api.esc(api.boardHref({program: api.state.p, lane, section: m.gadget ? 'gadgets' : 'map'}))}">${api.esc(m.title || m.path)}</a>${m.surface ? ` <span class="hint">${api.esc(m.surface)}</span>` : ''}</li>`).join('');
    const jsFiles = (js?.files || []).map(f => `<li>${f.js_url ? api.ext(f.js_url, null, f.unsafe_chars) : api.esc(String(f.sha256 || '').slice(0, 16))} <span class="hint">${api.esc(api.fmtBytes(f.bytes))} · ${api.esc(f.stage)}</span> <span class="rm-sigs">${signalChips(api, f.signals)}</span></li>`).join('');
    const jsLine = js ? `${js.served ? `${api.esc(api.fmtNum(js.served.files))} files (${api.esc(api.fmtBytes(js.served.bytes))}) served from this host, ${api.esc(js.served.swept)} swept.` : 'No JS files served from this host.'} ${js.pages ? `Its pages loaded ${api.esc(api.fmtNum(js.pages.files))} files from ${api.esc(js.pages.from_hosts.map(h => h.host).join(', '))}.` : 'No page of this host is recorded as loading JS (nothing was pulled for it).'}`
      : d.js_state === 'missing' ? 'No JS library for this lane.' : 'JS profile still computing.';
    const examples = (u.examples || []).slice(0, 15).map(e => `<li>${api.ext(e.url, null, e.unsafe_chars)}</li>`).join('');
    const status = api.bbhStatus(api.programName(api.state.p), host);
    drawer.painted = paintKey(api, d);
    const scroll = el.querySelector('.rm-d-body')?.scrollTop || 0;  // a repaint (program or JS arriving) keeps the place
    requestAnimationFrame(() => { const body = el.querySelector('.rm-d-body'); if (body && scroll) body.scrollTop = scroll; });
    el.innerHTML = `${head}<div class="rm-d-body">${stats}${routesNote}<div class="rm-d-actions">${urlsLink}${status ? `<button type="button" class="button sm ghost" data-ri-copy="${api.esc(status)}">${api.icon('clipboard')}<span>Copy bbh status</span></button>` : ''}</div>
      ${section('Busiest paths', (paths ? `<ul class="rm-d-list rm-d-paths">${paths}</ul>` : `<p class="hint">${(u.paths || []).length ? 'Only static files.' : 'No URLs indexed for this host.'}</p>`)
        + (pagePaths.length > 15 ? `<p class="hint">+${pagePaths.length - 15} more paths in the URL list.</p>` : '')
        + (assetPaths.length ? `<p class="hint">${assetPaths.length}${(u.paths || []).length >= 40 ? '+' : ''} static file paths (scripts, styles, images) not listed; the URL list has them.</p>` : '')
        + (u.sample_complete === false ? `<p class="hint">From the first ${api.esc(api.fmtNum(u.sampled))} URLs.</p>` : ''))}
      ${section('Parameters', params ? `<div class="rm-params">${params}</div>` : '<p class="hint">No parameters on this host\'s URLs.</p>', (u.params || []).length || null)}
      ${section('What was tested', testRows ? `<div class="ri-scroll"><table class="ri-table"><thead><tr><th>Lane</th><th>Family</th><th>Status</th><th class="num">Runs</th><th class="num">URLs</th></tr></thead><tbody>${testRows}</tbody></table></div>${recent ? `<ul class="rm-d-list">${recent}</ul>` : ''}` : '<p class="hint">No test runs recorded on this host.</p>')}
      ${section('Coverage questions', cov ? (cov.questions ? `<p class="hint">${Object.entries(cov.by_class || {}).map(([k, v]) => `${api.esc(k)} ${api.esc(v)}`).join(' · ')}</p><ul class="rm-d-list">${covItems}</ul>` : '<p class="hint">No coverage questions name this host.</p>') : '<p class="hint">No coverage database.</p>', cov?.questions)}
      ${section('Findings', findings ? `<ul class="rm-d-list">${findings}</ul>` : '<p class="hint">No findings name this host.</p>')}
      ${section('MapStore and gadgets', maps ? `<ul class="rm-d-list">${maps}</ul>` : '<p class="hint">No MapStore entries name this host.</p>', (b.map || []).length || null)}
      ${section('JavaScript', `<p class="hint">${jsLine}</p>${jsFiles ? `<ul class="rm-d-list">${jsFiles}</ul>` : ''}`)}
      ${section('Example URLs', examples ? `<ul class="rm-d-list">${examples}</ul>` : '<p class="hint">None.</p>')}
    </div>`;
  }

  // ---- events ------------------------------------------------------------------
  function toggleChip(list, key) {
    const chips = chipList(list);
    return (chips.includes(key) ? chips.filter(c => c !== key) : [...chips, key]).join(',');
  }
  function onClick(event, api) {
    const t = event.target.closest('button, a');
    if (!t) return false;
    const plain = event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey;
    if (t.dataset.rmMf) { api.go({mf: toggleChip(api.state.mf, t.dataset.rmMf)}); return true; }
    if (t.hasAttribute('data-rm-alljs')) { api.go({mf: toggleChip(api.state.mf, 'alljs')}); return true; }
    if (t.hasAttribute('data-rm-mtiles')) { api.go({mf: toggleChip(api.state.mf, 'tiles')}); return true; }
    if (t.hasAttribute('data-rm-htiles')) { api.go({hf: toggleChip(api.state.hf, 'tiles')}); return true; }
    if (t.dataset.rmMk) { api.go({mk: t.dataset.rmMk}); return true; }
    if (t.dataset.rmHf) { api.go({hf: toggleChip(api.state.hf, t.dataset.rmHf)}); return true; }
    if (t.dataset.rmHk) { api.go({hk: t.dataset.rmHk}); return true; }
    if (t.hasAttribute('data-rm-oos')) { api.go({oos: !api.state.oos}); return true; }
    if (t.hasAttribute('data-rm-close')) { closeDrawer(api); return true; }
    if (t.dataset.rmHost != null && !t.hasAttribute('data-rm-unsafe') && t.tagName === 'BUTTON' && plain) {
      drawer.returnFocus = {host: t.dataset.rmHost, within: t.closest('[id]')?.id || ''};
      api.go({host: t.dataset.rmHost}, true);
      return true;
    }
    if (t.hasAttribute('data-ri-urls') && drawer.el?.contains(t) && plain) closeDrawer(api, false);
    return false;
  }
  function closeDrawer(api, focus = true) {
    const back = drawer.returnFocus;
    api.go({host: ''}, false);
    if (focus && back) requestAnimationFrame(() => {
      const sel = `[data-rm-host="${CSS.escape(back.host)}"]`;
      (back.within && api.root.querySelector(`#${CSS.escape(back.within)} ${sel}`) || api.root.querySelector(sel))?.focus();
    });
  }
  document.addEventListener('keydown', event => {
    const host = document.querySelector('#recon-intel-host');
    if (!host || !lastApi) return;
    const typing = document.activeElement?.matches?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]');
    if (event.key === 'Escape' && !typing && drawer.el && !drawer.el.hidden && !document.querySelector('.popover, dialog[open]')) { event.preventDefault(); closeDrawer(lastApi); return; }
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return;
    const active = document.activeElement;
    if (active && (active.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]') || active.closest('.CodeMirror'))) return;
    const input = host.querySelector(lastApi.state.p ? '#rm-host-q' : '#ri-filter');
    if (input) { event.preventDefault(); input.focus(); input.select(); }
  });
  let lastApi = null;
  root.BoardReconMap = {
    ...helpers,
    overviewHtml: (api, rows) => { lastApi = api; return overviewHtml(api, rows); },
    programHtml: (api, d) => { lastApi = api; return programHtml(api, d); },
    keepProgram, onClick: (event, api) => { lastApi = api; return onClick(event, api); },
    // Repaints of the view (polling, typing in the filter) leave the drawer alone: scroll, focus and selection stay.
    syncDrawer: api => { lastApi = api; syncDrawer(api); if (drawer.host && drawer.data && drawer.painted !== paintKey(api, drawer.data)) paintDrawer(api); },
  };
})(typeof window !== 'undefined' ? window : globalThis);
