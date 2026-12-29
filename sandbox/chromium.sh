#!/bin/sh
# Playwright's Chromium as an ordinary command. The container is the sandbox (no user namespaces inside
# it), hence --no-sandbox; the proxy comes from the environment.
set -u
for found in /opt/ms-playwright/chromium-*/chrome-linux*/chrome; do :; done
[ -x "$found" ] || { echo 'chromium: no browser found in /opt/ms-playwright' >&2; exit 127; }
exec "$found" --no-sandbox --no-first-run --no-default-browser-check "$@"
