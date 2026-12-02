/* Findings ledger groups and display labels (feat/board-primitives; gadget labels since feat/board-gadgets-close-to-bug). Loaded before
 * app.js; also required by the Node tests. Display only: no stored or API value
 * changes, other tools read the same ledgers.
 *
 * The Findings ledger lists what can be submitted now, so only confirmed findings
 * show by default. The others sit behind "Show gadgets, unproven and
 * unconfirmed"; archived findings keep the existing "Show archived" toggle.
 *   archived     status archive or archived (as before)
 *   confirmed    status confirmed (an explicit status wins over the review tier, so a
 *                finding set to confirmed shows even with a DORMANT_* tier), or a
 *                CONFIRMED / MANUAL_CONFIRMED review tier
 *   gadget       status dormant (tier DORMANT_ACTIVE or any but DORMANT_HYPOTHETICAL),
 *                or no status with a DORMANT_* tier: shown as "Gadget"
 *   unproven     status dormant (or none) with tier DORMANT_HYPOTHETICAL: "Unproven"
 *   unconfirmed  everything else (raw, active, pending-review, ...), shown as recorded
 * The user never sees the word "dormant": the status column, its filter values and
 * the toggle use these labels. */
(function (root) {
  'use strict';
  const CONFIRMED_TIERS = ['CONFIRMED', 'MANUAL_CONFIRMED'];
  const HIDDEN = ['gadget', 'unproven', 'unconfirmed'];
  const BADGES = {gadget: 'Gadget', unproven: 'Unproven', unconfirmed: 'Unconfirmed'};
  const NAMES = {gadget: 'gadgets', unproven: 'unproven', unconfirmed: 'unconfirmed'};
  const text = value => String(value ?? '').trim();
  // The status shown for a finding: "Gadget" or "Unproven" for dormant ones, else the recorded status.
  function statusLabel(finding) {
    const status = text(finding?.status), tier = text(finding?.review_tier).toUpperCase();
    if (status.toLowerCase() === 'dormant' || (!status && tier.startsWith('DORMANT'))) return tier === 'DORMANT_HYPOTHETICAL' ? 'Unproven' : 'Gadget';
    return status;
  }
  function ledgerGroup(finding) {
    const status = text(finding?.status).toLowerCase(), tier = text(finding?.review_tier).toUpperCase();
    if (status === 'archive' || status === 'archived') return 'archived';
    if (status === 'confirmed') return 'confirmed';
    const label = statusLabel(finding);
    if (label === 'Gadget') return 'gadget';
    if (label === 'Unproven') return 'unproven';
    return CONFIRMED_TIERS.includes(tier) ? 'confirmed' : 'unconfirmed';
  }
  function groupCounts(findings) {
    const counts = {confirmed: 0, gadget: 0, unproven: 0, unconfirmed: 0, archived: 0};
    for (const finding of findings || []) counts[ledgerGroup(finding)]++;
    return counts;
  }
  // "Show gadgets, unproven and unconfirmed", naming only the groups present.
  function toggleText(counts) {
    const names = HIDDEN.filter(group => counts?.[group]).map(group => NAMES[group]);
    if (!names.length) return '';
    return `Show ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`}`;
  }
  const api = Object.freeze({HIDDEN, BADGES, statusLabel, ledgerGroup, groupCounts, toggleText});
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BoardFindingGroups = api;
})(typeof window !== 'undefined' ? window : globalThis);
