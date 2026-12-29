#!/bin/sh
# Build the checked-in project on Apple silicon. Xcode can build for a generic
# destination even when the installed simulator runtime differs from its SDK.
set -eu
cd "$(dirname "$0")/.."

action=build
mode=${1:-}
case "$mode" in
  simulator|test|test-pin|screenshots|networks|test-networks)
    target=aarch64-apple-ios-sim
    sdk=iphonesimulator
    # Xcode embeds a simulator-only app identifier for the real Keychain.
    signing=YES
    destination='generic/platform=iOS Simulator'
    if [ "$mode" != simulator ] && [ "$mode" != networks ]; then
      destination="platform=iOS Simulator,id=${2:?Pass a fresh iPhone simulator UDID}"
      action=test
    fi
    configuration=debug
    export CARGO_PROFILE_DEV_DEBUG=0
    case "$mode" in
      networks|test-networks) set -- ;;
      *) set -- --features smoke ;;
    esac
    ;;
  device)
    target=aarch64-apple-ios
    sdk=iphoneos
    signing=NO
    destination='generic/platform=iOS'
    configuration=release
    set -- --release
    ;;
  *)
    echo "Usage: sh scripts/build-ios.sh simulator|networks|device|test|test-pin|test-networks|screenshots [SIMULATOR_UDID]" >&2
    exit 2
    ;;
esac

export CARGO_TARGET_DIR="$PWD/target"
cargo build --locked -p seal-app --lib --target "$target" --features tauri/custom-protocol "$@"
derived="$CARGO_TARGET_DIR/xcode-$sdk"
set --
if [ "$mode" = test-networks ]; then
  set -- 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) SEAL_NETWORK_TEST' \
    -only-testing:SEALUITests/SEALUITests/testNetworkSwitch
elif [ "$mode" = test-pin ]; then
  set -- 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) SEAL_PIN_TEST' \
    -only-testing:SEALUITests/SEALUITests/testPinRoundTrip
elif [ "$mode" = screenshots ]; then
  set -- 'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) SEAL_STORE_SCREENSHOTS' \
    -only-testing:SEALUITests/SEALUITests/testStoreScreenshots
fi
xcodebuild -project src-tauri/gen/apple/seal-app.xcodeproj \
  -scheme seal-app_iOS -configuration "$configuration" -sdk "$sdk" \
  -destination "$destination" -derivedDataPath "$derived" \
  -parallel-testing-enabled NO CODE_SIGNING_ALLOWED="$signing" \
  SEAL_UNSIGNED_RUST_LIBRARY="$CARGO_TARGET_DIR/$target/$configuration/libseal_app_lib.a" "$@" "$action"
app="$derived/Build/Products/$configuration-$sdk/SEAL.app"
test -x "$app/SEAL"
echo "$app"
