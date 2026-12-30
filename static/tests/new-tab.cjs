// The Board tab that a click opens, once it has loaded.
//
// The app shell sends Cross-Origin-Opener-Policy, so a tab opened from the Board changes process while it loads, and
// Playwright 1.60 now and then loses it there (11 of 32 tabs with the header, 0 of 132 without): it says about:blank
// for good, or with context.route() holds the page's requests, which then never loads. A reload finds the tab again at
// the address the link opened. A link that opens nothing stays at about:blank through the reload, so the caller's own
// check still fails.
//
// For links only. A tab the page opens itself (window.open with noopener) is not lost (0 of 366), and by the time it has
// loaded the app may have moved on from the address it was opened at.
module.exports = async function newTab(context, action) {
  const [tab] = await Promise.all([context.waitForEvent('page'), action()]);
  tab.setDefaultTimeout(10000);
  const loaded = await tab.waitForURL(url => url.href !== 'about:blank', {timeout: 4000}).then(() => true, () => false);
  if (!loaded) await tab.reload();
  return tab;
};
