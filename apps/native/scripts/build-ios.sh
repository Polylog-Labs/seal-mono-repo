#!/bin/sh
# Build the checked-in project on Apple silicon. Xcode can build for a generic
# destination even when the installed simulator runtime differs from its SDK.
set -eu
cd "$(dirname "$0")/.."

action=build
case "${1:-}" in
  simulator|test)
    target=aarch64-apple-ios-sim
    sdk=iphonesimulator
    destination='generic/platform=iOS Simulator'
    if [ "$1" = test ]; then
      destination="platform=iOS Simulator,id=${2:?Pass a fresh iPhone simulator UDID}"
      action=test
    fi
    configuration=debug
    export CARGO_PROFILE_DEV_DEBUG=0
    set -- --features smoke
    ;;
  device)
    target=aarch64-apple-ios
    sdk=iphoneos
    destination='generic/platform=iOS'
    configuration=release
    set -- --release
    ;;
  *)
    echo "Usage: sh scripts/build-ios.sh simulator|device|test SIMULATOR_UDID" >&2
    exit 2
    ;;
esac

export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked -p seal-app --lib --target "$target" --features tauri/custom-protocol "$@"
derived="$CARGO_TARGET_DIR/xcode-$sdk"
xcodebuild -project src-tauri/gen/apple/seal-app.xcodeproj \
  -scheme seal-app_iOS -configuration "$configuration" -sdk "$sdk" \
  -destination "$destination" -derivedDataPath "$derived" \
  -parallel-testing-enabled NO CODE_SIGNING_ALLOWED=NO \
  SEAL_UNSIGNED_RUST_LIBRARY="$CARGO_TARGET_DIR/$target/$configuration/libseal_app_lib.a" "$action"
app="$derived/Build/Products/$configuration-$sdk/SEAL.app"
test -x "$app/SEAL"
echo "$app"
