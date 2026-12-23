#!/bin/bash
# Build and verify ad-hoc signed Apple Silicon and Intel distribution images.
set -euo pipefail
cd "$(dirname "$0")"
OUTDIR="$(pwd)/releases"
VERSION="$(node -p 'JSON.parse(require("fs").readFileSync("package.json", "utf8")).version')"
TARGET_DIR="${CARGO_TARGET_DIR:-$(pwd)/src-tauri/target}"
case "$TARGET_DIR" in
  /*) ;;
  *) TARGET_DIR="$(pwd)/$TARGET_DIR" ;;
esac
export CARGO_TARGET_DIR="$TARGET_DIR"
if [[ ! -d node_modules ]]; then
  npm install
fi
mkdir -p "$OUTDIR"
STAGE=""
trap 'if [[ -n "$STAGE" && -d "$STAGE" ]]; then rm -rf "$STAGE"; fi' EXIT
for arch in aarch64 x86_64; do
  target="$arch-apple-darwin"
  npx tauri build --target "$target" --bundles app
  app_dir="$TARGET_DIR/$target/release/bundle/macos/Weterm.app"
  codesign --verify --deep --strict "$app_dir"
  STAGE="$(mktemp -d "$OUTDIR/.dmg-stage.XXXXXX")"
  ditto "$app_dir" "$STAGE/Weterm.app"
  ln -s /Applications "$STAGE/Applications"
  image="$OUTDIR/Weterm_${VERSION}_${arch}.dmg"
  hdiutil create -volname "Weterm $VERSION" -srcfolder "$STAGE" -ov -format UDZO "$image"
  hdiutil verify "$image"
  rm -rf "$STAGE"
  STAGE=""
done
(cd "$OUTDIR" && shasum -a 256 "Weterm_${VERSION}_aarch64.dmg" "Weterm_${VERSION}_x86_64.dmg" > "SHA256SUMS-${VERSION}.txt")
# Regenerate the combined checksum list so older releases stay verifiable.
(cd "$OUTDIR" && shasum -a 256 Weterm_*.dmg > SHA256SUMS.txt)
ls -lh "$OUTDIR"/*.dmg
