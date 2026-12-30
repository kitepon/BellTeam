#!/bin/sh
# Replace the glob, minimatch, tar and postcss-selector-parser copies bundled inside the image's global npm with fixed ones (BugHub security_update CVEs against npm 12.x's bundled copies).
# Only copies older than the pinned versions are replaced, so a newer npm that already bundles fixed copies is left alone.
# shortcut: tar stays on the 7.x line (7.5.24): tar 8.x breaks npm 12.2.3 (npm pack: "source.once is not a function", ci fails); move to 8.x when npm supports it.
set -eu
NPM="${NPM_ROOT:-/usr/local/lib/node_modules/npm}"
: "${GLOB_VERSION:?}" "${MINIMATCH_VERSION:?}" "${TAR_VERSION:?}" "${POSTCSS_SELECTOR_PARSER_VERSION:?}"
older() { node -e 'const s=require(process.argv[1]+"/node_modules/semver");const v=require(process.argv[1]+"/node_modules/"+process.argv[2]+"/package.json").version;process.exit(s.lt(v,process.argv[3])?0:1)' "$NPM" "$1" "$2"; }
want=""
{ older glob "$GLOB_VERSION" || older minimatch "$MINIMATCH_VERSION"; } && want="$want glob@$GLOB_VERSION minimatch@$MINIMATCH_VERSION"
older tar "$TAR_VERSION" && want="$want tar@$TAR_VERSION"
older postcss-selector-parser "$POSTCSS_SELECTOR_PARSER_VERSION" && want="$want postcss-selector-parser@$POSTCSS_SELECTOR_PARSER_VERSION"
[ -n "$want" ] || { echo "npm bundled glob/minimatch/tar/postcss-selector-parser are already current"; exit 0; }
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$work"
echo '{"private":true}' > package.json
npm install --omit=dev --ignore-scripts --no-audit --no-fund $want
for d in $(ls node_modules | grep -v '^@'); do rm -rf "$NPM/node_modules/$d"; cp -a "node_modules/$d" "$NPM/node_modules/$d"; done
if [ -d node_modules/@isaacs ]; then for d in node_modules/@isaacs/*; do rm -rf "$NPM/node_modules/@isaacs/${d##*/}"; cp -a "$d" "$NPM/node_modules/@isaacs/"; done; fi
# npm must still pack, extract, install and query with the swapped copies: a failure here stops the image build.
mkdir smoke && cd smoke
echo '{"name":"smoke","version":"1.0.0"}' > package.json
echo ok > index.js
node "$NPM/bin/npm-cli.js" pack --silent > /dev/null
node "$NPM/bin/npm-cli.js" install --global --prefix "$work/prefix" --ignore-scripts --no-audit --no-fund ./smoke-1.0.0.tgz > /dev/null
node "$NPM/bin/npm-cli.js" query ':root' > /dev/null
echo "npm bundled copies now: glob $(node -p "require('$NPM/node_modules/glob/package.json').version") minimatch $(node -p "require('$NPM/node_modules/minimatch/package.json').version") tar $(node -p "require('$NPM/node_modules/tar/package.json').version") postcss-selector-parser $(node -p "require('$NPM/node_modules/postcss-selector-parser/package.json').version")"
