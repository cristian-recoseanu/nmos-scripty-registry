#!/usr/bin/env bash
# Fails if an nmos-testing results file contains failures, or if any query feature test did not pass.
# Usage: check-results.sh <results.json>
set -uo pipefail
FILE="${1:?results file required}"

if [ ! -f "$FILE" ]; then
  echo "ERROR: results file $FILE not found"
  exit 1
fi

# States that must never appear. 'Not Implemented' is how optional-but-supported features show up
# when we answer 501, so it counts as a regression for the query features we implement.
BAD=$(jq -r '.results[] | select(.state=="Fail" or .state=="Not Implemented" or .state=="Warning")
  | "\(.name): \(.state), detail: \(.detail // "")"' "$FILE")

# Query feature tests that must actively pass (not be skipped, unclear or manual).
REQUIRED="test_21_1 test_21_2 test_21_3 test_21_4 test_21_5 test_21_6 test_21_7 test_21_8 test_21_9 test_23 test_23_1 test_24 test_24_1 test_25"
NOT_PASSED=""
for t in $REQUIRED; do
  state=$(jq -r --arg t "$t" '[.results[] | select(.name==$t) | .state][0] // "Missing"' "$FILE")
  if [ "$state" != "Pass" ]; then
    NOT_PASSED+="$t: $state"$'\n'
  fi
done

STATUS=0
if [ -n "$BAD" ]; then
  echo "❌ Test failures:"; echo "$BAD"; STATUS=1
fi
if [ -n "$NOT_PASSED" ]; then
  echo "❌ Required query tests did not pass:"; echo -n "$NOT_PASSED"; STATUS=1
fi
[ $STATUS -eq 0 ] && echo "✅ All required tests passed"
exit $STATUS
