// The Board tab that a click opens, once it is at its address.
//
// The app shell sends Cross-Origin-Opener-Policy, so a tab opened from the Board changes process while it loads, and
// Playwright 1.60 now and then loses it there: the tab is loaded, but Playwright says about:blank for good (11 of 32
// tabs with the header, 0 of 132 without). A reload finds it again at the address the link opened. A link that opens
// nothing stays at about:blank through the reload, so the caller's own check still fails.
module.exports = async function newTab(context, action) {
  const [tab] = await Promise.all([context.waitForEvent('page'), action()]);
  tab.setDefaultTimeout(10000);
  const seen = await tab.waitForURL(url => url.href !== 'about:blank', {timeout: 4000, waitUntil: 'commit'}).then(() => true, () => false);
  if (!seen) await tab.reload();
  return tab;
};
