#!/usr/bin/env bash
TASK_NAME=test
source "$(dirname "$0")/common.sh"
bash scripts/build.sh
node --test dist/tests/*.test.js dist/tests/cost/*.test.js dist/tests/compat/*.test.js dist/tests/metrics/*.test.js dist/tests/sources/*.test.js
