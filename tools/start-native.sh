#!/bin/sh
set -eu
dist=packages/app/dist
stamp=$dist/.desktop-inputs
node=${npm_node_execpath:-$(command -v node)}
window=$dist/shia-window
if [ -d "$window.app" ]; then window=$window.app/Contents/MacOS/shia-window; fi
current() {
  [ -s "$stamp" ] && [ "$node" = "$(cat "$stamp")" ] && [ "$node" -ot "$stamp" ] &&
    [ -x "$dist/shia-start" ] && [ -x "$window" ] && [ -s "$dist/launch.js" ] &&
    [ -s "$dist/desktop-engine.js" ] && [ -s "$dist/renderer-engine.js" ] &&
    [ -s "$dist/renderer-cache/home-program.h" ] && [ -s "$dist/renderer-cache/home-1.bin" ] &&
    [ -s "$dist/renderer-cache/home-2.bin" ] || return 1
  changed=$(find package.json package-lock.json tsconfig*.json packages/*/src packages/*/tsconfig.json \
    packages/*/package.json packages/app/native packages/font/native tools/start-native.sh \
    tools/build-platform-fonts.mjs tools/build-renderer-sandbox.mjs tools/build-renderer-cache.mjs \
    tools/compile-home.mjs \( -newer "$stamp" -o -cnewer "$stamp" \) -print -quit) || return 1
  [ -z "$changed" ]
}
if [ "${SHIA_REBUILD:-0}" = 1 ] || ! current; then
  mkdir -p "$dist"
  tmp=$(mktemp "$dist/.desktop-inputs.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  printf '%s\n' "$node" > "$tmp"
  npm run build
  cmake -S packages/app/native -B "$dist/native" -DCMAKE_BUILD_TYPE=Release
  cmake --build "$dist/native" --config Release
  cmake --install "$dist/native" --config Release --prefix "$dist"
  mv "$tmp" "$stamp"
  trap - EXIT
fi
exec "$dist/shia-start" "$dist" "$node" "$@"
