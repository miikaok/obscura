#!/bin/sh
# Runs the given specs in Chromium and WebKit at the same time against
# OBSCURA_URL and prints a short summary. Logs: test-results/{chromium,webkit}.log
cd "$(dirname "$0")/.." && mkdir -p test-results
npx playwright test "$@" --project=chromium --reporter=line --output test-results/chromium >test-results/chromium.log 2>&1 &
scripts/e2e-webkit.sh "$@" --project=webkit --reporter=line --output test-results/webkit >test-results/webkit.log 2>&1 &
wait
for engine in chromium webkit; do
  echo "== $engine"
  sed 's/\x1b\[[0-9;]*m//g' "test-results/$engine.log" |
    grep -E '^ +[0-9]+ (passed|failed|flaky)|^ +[0-9]+\) |Error:|Expected|Received|^ +>|^ +[+] |^(chromium|webkit) ' | cut -c1-2200
done
