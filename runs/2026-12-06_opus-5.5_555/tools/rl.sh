#!/usr/bin/env bash
# rl.sh <tag> <command...>  — run a command, keep full stdout/stderr + exit code
# in logs/NNN-<tag>.txt and append one row to logs/index.md (command log).
RUN="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mkdir -p "$RUN/logs"
n=$(ls "$RUN/logs" | grep -c '^[0-9]\{3\}-')
n=$(printf "%03d" $((n+1)))
tag="$1"; shift
out="$RUN/logs/$n-$tag.txt"
start=$(date '+%Y-%m-%d %H:%M:%S')
{ printf '$'; printf ' %q' "$@"; echo; echo "# cwd: $(pwd)"; echo "# start: $start"; } > "$out"
"$@" >> "$out" 2>&1; rc=$?
echo "# exit: $rc  end: $(date '+%Y-%m-%d %H:%M:%S')" >> "$out"
[ -f "$RUN/logs/index.md" ] || printf '| # | tag | exit | started | log |\n|---|---|---|---|---|\n' > "$RUN/logs/index.md"
echo "| $n | $tag | $rc | $start | logs/$n-$tag.txt |" >> "$RUN/logs/index.md"
head -c 30000 "$out"
exit $rc
