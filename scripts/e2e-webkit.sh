#!/bin/sh
# Runs Playwright in its official container, for hosts that lack the system
# libraries WebKit needs. Usage: scripts/e2e-webkit.sh [playwright arguments]
# The app must already be served at OBSCURA_URL. Passes the other OBSCURA_ switches on.
set -eu
cd "$(dirname "$0")/.."
version=$(node -p "require('@playwright/test/package.json').version")
exec docker run --rm --network=host --ipc=host --user "$(id -u):$(id -g)" \
  -e HOME=/tmp -e OBSCURA_URL="${OBSCURA_URL:?}" -e OBSCURA_SETUP_CODE -e OBSCURA_LARGE -e OBSCURA_LIVE -e OBSCURA_STATE -e OBSCURA_EXTRAS \
  -v "$PWD:/app" -w /app "mcr.microsoft.com/playwright:v$version-noble" npx playwright test "$@"
