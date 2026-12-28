#!/usr/bin/env bash
# Writes synthetic versions to a disposable project in the integrated host.
# New actions use new keys. No credentials in filenames, logs or arguments.
set -euo pipefail
umask 077
export PROJECT=${FERAE_PROJECT_ID-${VIBE_PROJECT_ID-${PROJECT-}}}
: "${PROJECT:?set FERAE_PROJECT_ID to a disposable project UUID}"
unset FERAE_REQUEST_KEY VIBE_REQUEST_KEY
cd "$(dirname "$0")/.."
if (( $# > 1 )); then echo 'chart-demo.sh [--handoff | --resume]' >&2; exit 2; fi
case "${1:-}" in
  --resume) exec node scripts/chart-handoff.mjs resume ;;
  --handoff)
    test -f scripts/handoff-client.mjs || { echo 'missing integration handoff-client.mjs' >&2; exit 2; }
    node scripts/chart-handoff.mjs check ;;
  '') ;;
  *) echo 'chart-demo.sh [--handoff | --resume]' >&2; exit 2 ;;
esac
cli() { node scripts/work-client.mjs "$@"; }
catalog=$(cli tools "$PROJECT")
for tool in plot_csv markdown_note; do
  if ! jq -e --arg t "$tool" 'any(.items[]; .tool==$t and .version=="1" and .environment=="local")' <<<"$catalog" >/dev/null; then
    printf 'tool_unavailable %s/1/local\n' "$tool" >&2
    exit 2
  fi
done

# Each invocation opens a new HTTP client. A saved cursor can also be used
# after a page reload. Always verify the terminal state before dereferencing.
follow() {
  local id cursor end
  id=$(jq -er .id <<<"$1")
  cursor=$(jq -er .event_cursor <<<"$1")
  end=$(cli follow "$id" "$cursor" | tail -n 1)
  jq -ce --arg id "$id" 'select(.id==$id and .status=="succeeded" and .result.version_id)' <<<"$end"
}
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
printf 'item,count\nA,12\nB,14\n' > "$dir/input.csv"
v1=$(cli save "$(jq -nc --arg p "$PROJECT" '{project_id:$p,kind:"csv"}')" "$dir/input.csv")
job=$(cli run "$(jq -nc --argjson v "$v1" \
  '{project_id:$v.project_id,kind:"svg",tool:"plot_csv",version:"1",environment:"local",input_version_ids:[$v.id]}')")
rid=$(jq -er .id <<<"$job")
jq -c '{id,event_cursor}' <<<"$job"
cli list "$PROJECT" | jq -ec --arg id "$rid" '.items[] | select(.id==$id) | {id,status,stage}'
cli status "$rid" | jq -ec --arg id "$rid" 'select(.id==$id) | {id,status,stage}'
first=$(follow "$job")
old=$(jq -er .result.version_id <<<"$first")
cli get "$old" "$dir/v1.svg"

printf '# 第一次观测\n' > "$dir/note.md"
if [[ ${1:-} == --handoff ]]; then
  # Use the integrated Markdown frontend, passing only public IDs and a file.
  note_version=$(node scripts/handoff-client.mjs note "$PROJECT" "$old" "$dir/note.md" | jq -er .id)
else
  draft=$(cli save "$(jq -nc --arg p "$PROJECT" '{project_id:$p,kind:"draft"}')" "$dir/note.md")
  note=$(cli run "$(jq -nc --argjson d "$draft" --argjson v "$v1" --arg old "$old" \
    '{project_id:$d.project_id,kind:"markdown",tool:"markdown_note",version:"1",environment:"local",input_version_ids:[$d.id,$v.id,$old]}')")
  saved=$(follow "$note")
  note_version=$(jq -er .result.version_id <<<"$saved")
fi

# A manual edit and a rerun both check the head seen when editing started.
printf 'item,count\nA,12\nB,54\n' > "$dir/input.csv"
v2=$(cli save "$(jq -c '{project_id,kind,artifact_id,expected_version_id:.id}' <<<"$v1")" "$dir/input.csv")
next=$(cli run "$(jq -nc --argjson v "$v2" --argjson r "$first" \
  '{project_id:$v.project_id,kind:"svg",tool:"plot_csv",version:"1",environment:"local",input_version_ids:[$v.id],
    artifact_id:$r.result.artifact_id,expected_version_id:$r.result.version_id}')")
newer=$(follow "$next")
current=$(jq -er .result.version_id <<<"$newer")
cli get "$current" "$dir/v2.svg"
cli get "$note_version" "$dir/original.md"
grep -Fq "$(jq -er .id <<<"$v1")" "$dir/original.md"
grep -Fq "$old" "$dir/original.md"
cli get "$old" "$dir/reopened.svg"
cmp "$dir/v1.svg" "$dir/reopened.svg"
cli version "$current" |
  jq -ce --argjson v "$v2" --arg old "$old" --argjson r "$newer" \
    '{kind,linked:(.input_version_ids==[$v.id]),previous:(.parent_id==$old),run_matches:(.run_id==$r.id)} |
    select(.kind=="svg" and .linked and .previous and .run_matches)'
if [[ ${1:-} == --handoff ]]; then
  node scripts/chart-handoff.mjs select "$old" "$current" "$note_version"
fi
trap - EXIT
printf '%s\n' "$dir"
