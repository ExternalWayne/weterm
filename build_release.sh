#!/bin/bash
# Build Apple release assets on macOS. The tag workflow supplies the source archive.
set -euo pipefail
cd "$(dirname "$0")"
MODE="${1:-all}"
case "$MODE" in
  macos|ios|all) ;;
  *) echo "Usage: $0 [macos|ios|all]" >&2; exit 2 ;;
esac
VERSION="$(node -p "require('./package.json').version")"
TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
[[ "$TARGET_DIR" = /* ]] || TARGET_DIR="$PWD/$TARGET_DIR"
export CARGO_TARGET_DIR="$TARGET_DIR"
OUTDIR="${WETERM_RELEASE_DIR:-$TARGET_DIR/release-assets/$VERSION}"
mkdir -p "$OUTDIR"
OUTDIR="$(cd "$OUTDIR" && pwd)"
STAGE="$(mktemp -d "${TMPDIR:-/tmp}/weterm-build.XXXXXXXX")"
trap 'rm -rf "$STAGE"' EXIT
if [[ ! -d node_modules ]]; then npm ci; fi
npm test
npm run build
CONFIG='{"build":{"beforeBuildCommand":""}}'

check_bundle() {
  local plist="$1" expected_id="$2"
  [[ "$(plutil -extract CFBundleShortVersionString raw "$plist")" = "$VERSION" ]]
  [[ "$(plutil -extract CFBundleIdentifier raw "$plist")" = "$expected_id" ]]
}

if [[ "$MODE" != ios ]]; then
  npm run tauri -- build --target universal-apple-darwin --bundles app --ci --config "$CONFIG"
  app="$TARGET_DIR/universal-apple-darwin/release/bundle/macos/Weterm.app"
  check_bundle "$app/Contents/Info.plist" com.weterm.desktop
  codesign --verify --all-architectures --deep --strict "$app"
  archs="$(lipo -archs "$app/Contents/MacOS/weterm")"
  [[ "$archs" = *arm64* && "$archs" = *x86_64* ]]
  mkdir "$STAGE/mac"
  ditto --norsrc "$app" "$STAGE/mac/Weterm.app"
  ln -s /Applications "$STAGE/mac/Applications"
  image="Weterm_${VERSION}_macOS_universal.dmg"
  hdiutil create -volname "Weterm $VERSION" -srcfolder "$STAGE/mac" -format UDZO "$STAGE/$image"
  hdiutil verify "$STAGE/$image"
  mv "$STAGE/$image" "$OUTDIR/"
fi

if [[ "$MODE" != macos ]]; then
  # Simulator Keychain access needs local signing. The device build is unsigned.
  npm run tauri -- ios build --target aarch64-sim --ci --config "$CONFIG"
  ios_dir="src-tauri/gen/apple/build"
  sim="$ios_dir/arm64-sim/Weterm.app"
  check_bundle "$sim/Info.plist" com.weterm.ios
  codesign --verify --deep --strict "$sim"
  zip="Weterm_${VERSION}_iOS_simulator_arm64.zip"
  ditto -c -k --norsrc --keepParent "$sim" "$STAGE/$zip"
  ditto -x -k "$STAGE/$zip" "$STAGE/simulator"
  codesign --verify --deep --strict "$STAGE/simulator/Weterm.app"
  npm run tauri -- ios build --target aarch64 --no-sign --ci --config "$CONFIG"
  ipa="Weterm_${VERSION}_iOS_arm64_unsigned.ipa"
  cp "$ios_dir/arm64/Weterm.ipa" "$STAGE/$ipa"
  unzip -q "$STAGE/$ipa" -d "$STAGE/device"
  device="$STAGE/device/Payload/Weterm.app"
  check_bundle "$device/Info.plist" com.weterm.ios
  [[ ! -e "$device/embedded.mobileprovision" && ! -e "$device/_CodeSignature" ]]
  xcrun vtool -show-build "$device/Weterm" | grep -E 'platform IOS$'
  xcrun vtool -show-build "$sim/Weterm" | grep -E 'platform IOSSIMULATOR$'
  mv "$STAGE/$zip" "$STAGE/$ipa" "$OUTDIR/"
fi

echo "Verified Apple assets in $OUTDIR"
