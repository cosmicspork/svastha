#!/usr/bin/env bash
# Reads changed paths, NUL-separated, and prints `true` when any of them needs a
# build, `false` when all are prose. Prose is a list of files known to feed no
# build or test; anything not on it counts as code, README.md included (cargo
# packages it). No paths at all is `true`: it means the listing went wrong.
set -euo pipefail

seen=false
while IFS= read -r -d '' path; do
  seen=true
  case "$path" in
    AGENTS.md | CLAUDE.md) ;;
    # `*` crosses slashes here, so nested pages match too.
    docs/*.md) ;;
    *)
      echo true
      exit 0
      ;;
  esac
done

if $seen; then echo false; else echo true; fi
