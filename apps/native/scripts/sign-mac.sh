#!/bin/sh
# Sign a built Mac app for TestFlight and the Mac App Store, check it and make the
# installer package. Nothing is uploaded. Keep the profile outside the checkout.
set -eu
# Apple refuses a package with files that only their owner can read.
umask 022
cd "$(dirname "$0")/.."

network=${1:-}
case "$network" in
  mainnet) set -- --signed ;;
  sepolia) set -- --signed --sepolia ;;
  *)
    echo "Usage: sh scripts/sign-mac.sh mainnet|sepolia" >&2
    exit 2
    ;;
esac
: "${MAC_APP_IDENTITY:?Set the Apple Distribution certificate name}"
: "${MAC_INSTALLER_IDENTITY:?Set the Mac Installer Distribution certificate name}"
: "${MAC_PROVISION_PROFILE:?Set the path of the Mac App Store profile}"

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
out="$PWD/target/mac-app-store"
app="$out/SEAL.app"
rm -rf "$out"
mkdir -p "$out"
ditto target/release/bundle/macos/SEAL.app "$app"
cp "$MAC_PROVISION_PROFILE" "$app/Contents/embedded.provisionprofile"
xattr -cr "$app"
chmod -R u+w,a+rX "$app"

# The profile says which team and app identifier Apple allows. Everything else comes
# from the source entitlements.
security cms -D -i "$MAC_PROVISION_PROFILE" -o "$work/profile.plist"
cp src-tauri/Entitlements.plist "$work/entitlements.plist"
for key in com.apple.application-identifier com.apple.developer.team-identifier; do
  value=$(/usr/libexec/PlistBuddy -c "Print :Entitlements:$key" "$work/profile.plist")
  /usr/libexec/PlistBuddy -c "Add :$key string $value" "$work/entitlements.plist"
done
codesign --force --options runtime --timestamp \
  --entitlements "$work/entitlements.plist" --sign "$MAC_APP_IDENTITY" "$app"
npm run check:apple -- "$@" "$app"
productbuild --component "$app" /Applications --sign "$MAC_INSTALLER_IDENTITY" "$out/SEAL.pkg"
pkgutil --check-signature "$out/SEAL.pkg"
echo "$out/SEAL.pkg"
