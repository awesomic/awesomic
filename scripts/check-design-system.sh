#!/usr/bin/env bash
# Fails when UI code gains a class the design system retired (AGENTS.md § Non-negotiable
# implementation rules).
#
# Awesomic Studio ships one in-app design system — shadcn/ui Mira, style id `radix-mira`,
# tokens in ui/src/index.css. A second palette survives next to it in the `@theme` block
# (`--color-surface`, `--color-text-secondary`, `--color-app-bg`, the `glass*` aliases,
# `--font-display`, the `--text-studio-*` scale). Both compile, so `bg-surface
# text-text-secondary` is silently accepted by Tailwind and renders blue-tinted grays
# beside Mira's neutral ones — the single largest source of "this page looks dirty" in
# the §113 audit. Arbitrary hex and pixel values, and controls hand-rolled from a raw
# <button>/<input>, do the same to spacing, radii and focus rings.
#
# This is a ratchet, not a clean-tree check. ~170 files were already offending when the
# gate landed, so the counts are committed to scripts/design-system-baseline.generated.txt
# and only the direction is enforced: a file may not gain violations, and a file absent
# from the baseline may not appear. A count that drops also fails — with a message telling
# you to commit the regenerated file — so every cleanup PR shrinks the committed baseline
# and the number moves one way only.
#
#   bash scripts/check-design-system.sh             # verify
#   bash scripts/check-design-system.sh --update    # regenerate, for a cleanup PR
set -euo pipefail

UPDATE=0
if [ "${1:-}" = "--update" ]; then
  UPDATE=1
  shift
fi

ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
SCAN_DIR="${1:-$ROOT/ui/src}"
BASELINE="$ROOT/scripts/design-system-baseline.generated.txt"

if [ ! -d "$SCAN_DIR" ]; then
  echo "UI source dir not found: $SCAN_DIR" >&2
  exit 2
fi

SCAN="$(mktemp "${TMPDIR:-/tmp}/design-system-scan.XXXXXX")"
REPORT="$(mktemp "${TMPDIR:-/tmp}/design-system-report.XXXXXX")"
trap 'rm -f "$SCAN" "$REPORT"' EXIT

# Tests, fixtures and the vendored editor are out of scope: they are not product surface,
# and vendor/ is upstream code we do not restyle.
list_files() {
  find "$SCAN_DIR" \
    \( -path '*/vendor' -o -name '__tests__' -o -name 'node_modules' \) -prune -o \
    \( -name '*.tsx' -o -name '*.ts' \) ! -name '*.test.*' ! -name '*.spec.*' -print0
}

export DS_ROOT="$ROOT"

# Whole-file matching, not line-by-line: a control hand-rolled in JSX almost never fits on
# one line. Measured on this tree, `<button ... className=` matches 5 times per line and
# 168 times per file — a line-based gate would have shipped blind to 97% of them.
# xargs may split long paths into multiple batches; sort their combined output
# so workspace path length and filesystem order cannot change the baseline.
list_files | xargs -0 perl -e '
use strict; use warnings;

# Retired Awesomic palette. The leading and trailing boundaries keep `text-text-muted`
# from also claiming Mira`s `text-muted-foreground`, and `bg-surface` from `bg-surface-2`.
my $TOKEN = qr/(?<![\w-])(?:bg|text|border|ring|from|to|via|fill|stroke|divide|placeholder|shadow|decoration)-(?:app-bg|surface|elevated|hover|text-primary|text-secondary|text-muted|text-faint|accent-hover|accent-muted|border-strong|border-accent|glass-bg|glass-border)(?![\w-])/;
my $UTIL  = qr/(?<![\w-])(?:btn-black-beveled|glass-panel|glass-card|glass-strong|marketing-[a-z-]+|font-display|text-studio-[a-z]+)(?![\w-])/;
my $HEX   = qr/(?<![\w-])(?:bg|text|border|fill|stroke|from|to|via|shadow|ring)-\[#[0-9a-fA-F]+(?:\/[0-9.]+)?\]/;
my $SIZE  = qr/(?<![\w-])(?:w|h|min-w|min-h|max-w|max-h|p|px|py|pt|pb|pl|pr|gap|size|rounded|text|leading)-\[[0-9.]+(?:px|rem)\]/;
# `=>` is admitted inside the tag on purpose: an inline arrow handler is the normal way
# to write one of these, and a plain [^>]* stops dead at the `>` of `() => ...`. The bound
# keeps a tag with no className from scanning to the end of the file.
my $CTRL  = qr/<(button|input|textarea|select)\s(?:[^>]|=>){0,400}?className=/s;

my $root = $ENV{DS_ROOT} // "";
for my $file (sort @ARGV) {
  open my $fh, "<", $file or die "design-system gate could not read $file: $!\n";
  local $/;
  my $src = <$fh>;
  close $fh;

  my %labels;
  for my $re ($TOKEN, $UTIL, $HEX, $SIZE) {
    while ($src =~ /$re/g) { $labels{$&}++ }
  }
  # Report a control by its tag, not by the matched text: the match spans attributes and
  # newlines, and printing it would make the failure unreadable.
  while ($src =~ /$CTRL/g) { $labels{"<$1 className>"}++ }

  my $count = 0;
  $count += $_ for values %labels;
  next unless $count;

  my $rel = $file;
  $rel =~ s/^\Q$root\E\///;
  print join("\t", $rel, $count, join(", ", sort keys %labels)), "\n";
}
' | LC_ALL=C sort > "$SCAN"

files=$(wc -l < "$SCAN" | tr -d ' ')
violations=$(awk -F'\t' '{s += $2} END {print s + 0}' "$SCAN")

write_baseline() {
  mkdir -p "$(dirname "$BASELINE")"
  {
    echo "# Design-system violation baseline — generated. Do not edit by hand."
    echo "#"
    echo "# One line per offending file: <path><TAB><violation count>. Regenerate with"
    echo "# \`bash scripts/check-design-system.sh --update\`."
    echo "#"
    echo "# The counts are a ratchet: a cleanup PR lowers them and commits the result, and"
    echo "# nothing may raise them. A line that disappears here is a file that reached the"
    echo "# Mira token set. The goal state for this file is empty."
    echo "#"
    echo "# files: $files"
    echo "# violations: $violations"
    cut -f1,2 "$SCAN"
  } > "$BASELINE"
}

if [ "$UPDATE" -eq 1 ]; then
  write_baseline
  echo "Regenerated ${BASELINE#"$ROOT/"}: $files files, $violations violations."
  exit 0
fi

if [ ! -f "$BASELINE" ]; then
  echo "Missing baseline: $BASELINE" >&2
  echo "Seed it with: bash scripts/check-design-system.sh --update" >&2
  exit 2
fi

# Compare against the committed baseline before rewriting it. Diffing the regenerated file
# alone would report that something moved; only this comparison can name the file and the
# exact class, which is the difference between a gate a developer acts on and one they
# route around.
awk -F'\t' '
  FNR == NR {
    if ($0 !~ /^#/ && NF >= 2) baseline[$1] = $2
    next
  }
  {
    if (!($1 in baseline)) printf "  %s is new to the gate — %d violation(s): %s\n", $1, $2, $3
    else if ($2 > baseline[$1]) printf "  %s went from %d to %d violations; it now carries: %s\n", $1, baseline[$1], $2, $3
  }
' "$BASELINE" "$SCAN" > "$REPORT"

if [ -s "$REPORT" ]; then
  echo "Design-system regression — retired classes or hand-rolled controls were added:" >&2
  cat "$REPORT" >&2
  echo >&2
  echo "Use the Mira token set in ui/src/index.css and the primitives in ui/src/components/ui/." >&2
  echo "See AGENTS.md § Non-negotiable implementation rules." >&2
  exit 1
fi

write_baseline

if ! git diff --quiet -- "$BASELINE" 2>/dev/null; then
  echo "The design-system baseline improved — commit the regenerated file:" >&2
  echo >&2
  git --no-pager diff --stat -- "$BASELINE" >&2
  echo >&2
  echo "  git add ${BASELINE#"$ROOT/"}" >&2
  exit 1
fi

echo "OK: $files files, $violations violations, none above the committed baseline"
