#!/usr/bin/env bash
# Publish docs/wiki to the GitHub Wiki of this repository.
#
# Usage (run from the repository root):
#   scripts/publish-wiki.sh
#       Clones https://github.com/<owner>/<repo>.wiki.git (derived from `git remote get-url origin`), replaces its
#       pages with docs/wiki/*.md converted for the wiki, commits and pushes.
#   DRY_RUN=1 scripts/publish-wiki.sh <output-dir>
#       Converts the pages into <output-dir> and stops. Nothing is cloned, committed or pushed.
#
# Before the first run the GitHub Wiki must be enabled and have one page created in the web interface: GitHub does
# not create the wiki's git repository until then.
#
# Link conversion for the wiki (images and links to repository files point at the main branch):
#   (page.md)            -> (page)
#   (page.md#anchor)     -> (page#anchor)
#   (../images/X.png)    -> https://raw.githubusercontent.com/<owner>/<repo>/main/docs/images/X.png
#   (../../FILE)         -> https://github.com/<owner>/<repo>/blob/main/FILE        (repository root)
#   (../FILE)            -> https://github.com/<owner>/<repo>/blob/main/docs/FILE   (docs folder)
# README.md in docs/wiki is the folder's own index and is not published as a wiki page.
set -euo pipefail

die() {
  echo "publish-wiki: $*" >&2
  exit 1
}

repo_root=$(git rev-parse --show-toplevel 2>/dev/null) || die "not inside a git repository"
[ "$repo_root" = "$(pwd -P)" ] || die "run this from the repository root: $repo_root"
[ -d docs/wiki ] || die "docs/wiki not found"

remote=$(git remote get-url origin 2>/dev/null) || die "no 'origin' remote"
case "$remote" in
  https://github.com/*) path=${remote#https://github.com/} ;;
  http://github.com/*) path=${remote#http://github.com/} ;;
  git@github.com:*) path=${remote#git@github.com:} ;;
  ssh://git@github.com/*) path=${remote#ssh://git@github.com/} ;;
  *) die "origin is not a github.com repository: $remote" ;;
esac
path=${path%.git}
path=${path%/}
owner=${path%%/*}
repo=${path#*/}
if [ -z "$owner" ] || [ -z "$repo" ] || [ "$repo" = "$path" ] || [ "${repo#*/}" != "$repo" ]; then
  die "cannot read owner and repository from: $remote"
fi

wiki_url="https://github.com/$owner/$repo.wiki.git"
raw_base="https://raw.githubusercontent.com/$owner/$repo/main/docs/images"
blob_base="https://github.com/$owner/$repo/blob/main"

# Every .md page in docs/wiki except the folder index README.md.
pages=()
for f in docs/wiki/*.md; do
  [ -e "$f" ] || continue
  [ "$(basename "$f")" = "README.md" ] && continue
  pages+=("$repo_root/$f")
done
[ "${#pages[@]}" -gt 0 ] || die "no pages found in docs/wiki"

# convert SRC DST: rewrite the links of one page for the wiki.
convert() {
  sed -E \
    -e "s|\]\(\.\./images/([^)]+)\)|](${raw_base}/\1)|g" \
    -e "s|\]\(\.\./\.\./([^)]+)\)|](${blob_base}/\1)|g" \
    -e "s|\]\(\.\./([^)]+)\)|](${blob_base}/docs/\1)|g" \
    -e 's|\]\(([A-Za-z0-9_-]+)\.md\)|](\1)|g' \
    -e 's|\]\(([A-Za-z0-9_-]+)\.md(#[^)]*)\)|](\1\2)|g' \
    "$1" > "$2"
}

if [ "${DRY_RUN:-0}" = "1" ]; then
  out_dir=${1:-}
  [ -n "$out_dir" ] || die "DRY_RUN=1 needs an output folder: DRY_RUN=1 scripts/publish-wiki.sh <output-dir>"
  mkdir -p "$out_dir"
  for src in "${pages[@]}"; do
    convert "$src" "$out_dir/$(basename "$src")"
  done
  echo "dry run: wrote ${#pages[@]} converted pages to $out_dir (nothing cloned, committed or pushed)"
  echo "dry run: would publish to $wiki_url"
  exit 0
fi

command -v git >/dev/null || die "git is not installed"
git config user.name >/dev/null 2>&1 && git config user.email >/dev/null 2>&1 \
  || die "set git user.name and user.email before publishing"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if ! git clone --quiet "$wiki_url" "$tmp/wiki" 2>"$tmp/clone.err"; then
  cat "$tmp/clone.err" >&2
  die "cannot clone $wiki_url. If the wiki repository does not exist yet, enable the Wiki in the repository
settings (Settings > Features > Wikis), create the first page in the web interface (Wiki > Create the first page),
then run this script again. Otherwise check your access to the repository."
fi

cd "$tmp/wiki"
# Remove the pages currently in the wiki so pages deleted from docs/wiki are removed there too.
git ls-files -z -- '*.md' | xargs -0 -r git rm -q --
for src in "${pages[@]}"; do
  convert "$src" "$tmp/wiki/$(basename "$src")"
done
git add -A

if git diff --cached --quiet; then
  echo "publish-wiki: the wiki already matches docs/wiki; nothing to push"
  exit 0
fi

source_rev=$(git -C "$repo_root" rev-parse --short HEAD)
git commit --quiet -m "Publish docs/wiki from ${source_rev}"
git push --quiet origin HEAD
echo "publish-wiki: published ${#pages[@]} pages to $wiki_url"
