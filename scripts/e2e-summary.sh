#!/bin/sh
# Prints what failed in Playwright line-reporter logs. Usage: scripts/e2e-summary.sh <log>...
for log in "$@"; do
  echo "== $log"
  sed 's/\x1b\[[0-9;]*m//g' "$log" |
    grep -E '^ +[0-9]+ (passed|failed|flaky|skipped)|^ +[0-9]+\) |Error:|Expected|Received|^ +>' | cut -c1-300 | head -40
done
