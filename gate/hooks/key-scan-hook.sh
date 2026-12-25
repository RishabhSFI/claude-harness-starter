#!/bin/sh
# The shared part of the three key scan hooks. Not a hook itself: pre-commit, pre-merge-commit and pre-push call it.
#   sh key-scan-hook.sh <hook name> [the hook's own arguments]
# It runs gate/key-scan.mjs, stops the commit, merge or push on a finding, and stops it too when the scan could not
# run or printed no result (silence is never a pass). Then it hands over to the repo's own hook of the same name.
hook="$1"
shift
HARNESS="${HARNESS_DIR:-$HOME/Projects/claude-harness}"
case "$hook" in
  pre-push) what=push; What=Push ;;
  pre-merge-commit) what=merge; What=Merge ;;
  *) what=commit; What=Commit ;;
esac
stop() {
  echo "key-scan: could not run: $1, so this $what was not scanned. $What stopped." >&2
  exit 1
}
command -v node >/dev/null 2>&1 || stop "node is not on PATH"
[ -f "$HARNESS/gate/key-scan.mjs" ] || stop "$HARNESS/gate/key-scan.mjs is missing"

refs=""
if [ "$hook" = pre-push ]; then
  # git lists what is being pushed on stdin. Keep it: the repo's own pre-push (Git LFS has one) needs it too.
  # $1 is the name of the remote: a new branch is scanned for every commit that remote does not have yet.
  refs="$(cat)"
  out="$(printf '%s\n' "$refs" | node "$HARNESS/gate/key-scan.mjs" --push "$1" 2>&1)"
  code=$?
else
  out="$(node "$HARNESS/gate/key-scan.mjs" 2>&1)"
  code=$?
fi
printf '%s\n' "$out" >&2
# A Node warning can print before the result, so look for the result line anywhere, not only first.
printf '%s\n' "$out" | grep -q '^key-scan: ' || stop "the scan printed no result"
if [ "$code" -ne 0 ]; then
  echo "$What stopped by the key scan. Do not pass --no-verify: fix what it names, or ask the owner." >&2
  exit 1
fi

hooks="$(git rev-parse --git-common-dir 2>/dev/null)/hooks"
for next in "$hooks/$hook.local" "$hooks/$hook"; do
  # Skip a hook that is itself a key scan hook (this harness or another copy of it): handing over to it would call this script again, for ever.
  if [ -x "$next" ] && [ ! "$next" -ef "$HARNESS/gate/hooks/$hook" ] && ! grep -q '^exec sh .*key-scan-hook\.sh' "$next" 2>/dev/null; then
    if [ "$hook" = pre-push ]; then
      printf '%s\n' "$refs" | "$next" "$@"
      exit $?
    fi
    exec "$next" "$@"
  fi
done
exit 0
