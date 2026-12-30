#!/usr/bin/env bash
# Run by the rust CI job. Mostly paths picked to pass for prose without being it.
set -euo pipefail
cd "$(dirname "$0")"

fail=0
expect() {
  local want=$1 got
  shift
  got=$(if [ $# -gt 0 ]; then printf '%s\0' "$@"; fi | bash ./has-code.sh)
  if [ "$got" != "$want" ]; then
    printf 'want %s, got %s:' "$want" "$got"
    printf ' %q' "$@"
    echo
    fail=1
  fi
}

expect false docs/ARCHITECTURE.md
expect false docs/guides/nested.md AGENTS.md CLAUDE.md

expect true
expect true README.md
expect true crates/core/README.md
expect true spec/README.md
expect true fixtures/notes.md
expect true docs/screenshots/home.png
expect true docs/build.rs
expect true crates/docs/page.md
expect true crates/core/AGENTS.md
expect true docs/ARCHITECTURE.md crates/core/src/lib.rs
expect true crates/core/src/lib.rs docs/ARCHITECTURE.md
expect true $'docs/a.md\ncrates/core/src/lib.rs'
expect true $'crates/x.rs\ndocs/a.md'

# A source file moved into docs/ is a deletion of code. The listing has to run
# with --no-renames for the old path to show; hold ci.yml to that too.
repo=$(mktemp -d)
trap 'rm -rf "$repo"' EXIT
git -C "$repo" init -q
git -C "$repo" config user.email ci@example.invalid
git -C "$repo" config user.name ci
echo 'fn main() {}' > "$repo/main.rs"
git -C "$repo" add . && git -C "$repo" commit -qm one
mkdir "$repo/docs" && git -C "$repo" mv main.rs docs/main.md && git -C "$repo" commit -qm two
command=$(grep -o 'git diff .*HEAD^1 HEAD' ../workflows/ci.yml)
got=$(cd "$repo" && eval "$command" | bash "$OLDPWD/has-code.sh")
if [ "$got" != true ]; then
  echo "want true, got $got: a source file renamed into docs/"
  fail=1
fi

exit $fail
