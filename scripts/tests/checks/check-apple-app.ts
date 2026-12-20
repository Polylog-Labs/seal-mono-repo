/** Read-only inspection of an already built UI or an Apple bundle. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { walletBuildRecord } from "../../lib/wallet-inputs.ts";
import {
  checkAppleBinary,
  checkAppleWallet,
} from "../../release/apple-wallet.ts";

const { values, positionals } = parseArgs({
  options: {
    release: { type: "boolean" },
    signed: { type: "boolean" },
    sepolia: { type: "boolean" },
  },
  allowPositionals: true,
});
const root = fileURLToPath(new URL("../../../", import.meta.url));
const native = join(root, "apps/native/src-tauri");
const site = join(root, "apps/web/dist-app");
const config = JSON.parse(
  readFileSync(join(native, "tauri.conf.json"), "utf8"),
);
const release = Boolean(values.release || values.signed);
assert.ok(
  !values.sepolia || release,
  "Use --sepolia with --release or --signed",
);
const mode = values.sepolia ? "sepolia" : release ? "mainnet" : "development";

function plist(file: string, input?: Buffer) {
  return JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", file], {
      input,
      encoding: "utf8",
    }),
  );
}

function checkSignature(path: string, mac: boolean) {
  // Verify all nested code, but apply the app identifier only to the outer bundle.
  execFileSync("codesign", ["--verify", "--strict", "--deep", path]);
  execFileSync("codesign", [
    "--verify",
    "--strict",
    "--test-requirement",
    `=anchor apple generic and identifier "${config.identifier}"`,
    path,
  ]);
  const signature = execFileSync(
    "codesign",
    ["--display", "--entitlements", "-", "--xml", path],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  assert.ok(signature.length, "Missing signed entitlements");
  const rights = plist("-", signature);
  const key = mac
    ? "com.apple.application-identifier"
    : "application-identifier";
  assert.ok(
    rights[key]?.endsWith("." + config.identifier),
    "Missing signed application identifier",
  );
  assert.ok(
    !rights["get-task-allow"] && !rights["com.apple.security.get-task-allow"],
    "Debug entitlement in release",
  );
  // App Sandbox is required on the Mac App Store. Each other right is one the app uses.
  if (mac)
    for (const right of [
      "app-sandbox",
      "network.client",
      "files.user-selected.read-write",
      "device.camera",
    ])
      assert.equal(
        rights["com.apple.security." + right],
        true,
        "Missing entitlement " + right,
      );
}

async function bundle(path: string) {
  const mac = existsSync(join(path, "Contents/Info.plist"));
  const contents = mac ? join(path, "Contents") : path;
  const resources = mac ? join(contents, "Resources") : path;
  const info = plist(join(contents, "Info.plist"));
  assert.equal(info.CFBundleIdentifier, config.identifier);
  assert.equal(info.CFBundleShortVersionString, config.version);
  const platform = config.bundle[mac ? "macOS" : "iOS"];
  assert.match(info.CFBundleVersion, /^[1-9]\d{0,3}(?:\.\d{1,2}){0,2}$/);
  assert.equal(
    info.CFBundleVersion,
    platform.bundleVersion,
    "Unexpected build number",
  );
  const minimum = mac ? info.LSMinimumSystemVersion : info.MinimumOSVersion;
  assert.equal(minimum, platform.minimumSystemVersion);
  const executable = join(
    mac ? join(contents, "MacOS") : contents,
    info.CFBundleExecutable,
  );
  // The wallet should open SEAL payments without taking over ordinary JSON files.
  assert.deepEqual(info.CFBundleDocumentTypes, [
    {
      CFBundleTypeName: "SEAL payment",
      CFBundleTypeRole: "Viewer",
      LSHandlerRank: "Owner",
      LSItemContentTypes: ["app.sealpool.payment"],
    },
  ]);
  const payment = info.UTExportedTypeDeclarations?.[0];
  assert.equal(payment?.UTTypeIdentifier, "app.sealpool.payment");
  assert.deepEqual(payment.UTTypeTagSpecification, {
    "public.filename-extension": ["sealpayment"],
    "public.mime-type": ["application/vnd.sealpool.payment+json"],
  });
  for (const type of ["public.json", "public.data", "public.content"])
    assert.ok(payment.UTTypeConformsTo.includes(type));
  const required = ["NSCameraUsageDescription"];
  if (!mac) {
    required.push("NSFaceIDUsageDescription");
    assert.ok(info.UIApplicationSceneManifest, "Missing scene support");
    assert.ok(info.UIDeviceFamily.includes(1), "Missing iPhone support");
    assert.equal(
      info.CFBundleIcons?.CFBundlePrimaryIcon?.CFBundleIconName,
      "AppIcon",
      "Missing iPhone app icon",
    );
    if (info.UIDeviceFamily.includes(2))
      assert.equal(
        info["CFBundleIcons~ipad"]?.CFBundlePrimaryIcon?.CFBundleIconName,
        "AppIcon",
        "Missing iPad app icon",
      );
    assert.ok(existsSync(join(path, "Assets.car")), "Missing asset catalog");
    if (release)
      assert.deepEqual(
        info.CFBundleSupportedPlatforms,
        ["iPhoneOS"],
        "Cannot release a simulator build",
      );
  }
  for (const key of required) assert.ok(info[key]?.trim(), "Missing " + key);
  for (const locale of [
    "en",
    "es",
    "ja",
    "ko",
    "pt-BR",
    "ru",
    "tr",
    "zh-Hans",
  ]) {
    const messages = plist(
      join(resources, locale + ".lproj/InfoPlist.strings"),
    );
    for (const key of required)
      assert.ok(messages[key]?.trim(), "Missing " + locale + " " + key);
  }
  const privacy = plist(join(resources, "PrivacyInfo.xcprivacy"));
  assert.deepEqual(
    privacy,
    plist(join(native, "PrivacyInfo.xcprivacy")),
    "Privacy manifest differs from source",
  );
  assert.equal(privacy.NSPrivacyTracking, false);
  const record = readFileSync(join(resources, "seal-build-inputs.json"));
  const build = await checkAppleWallet(root, site, record, mode);
  // Xcode moves the debug build's code into a dylib for simulator previews.
  const debug = executable + ".debug.dylib";
  const simulator =
    !mac && info.CFBundleSupportedPlatforms?.[0] === "iPhoneSimulator";
  const target = mac ? "MACOS" : simulator ? "IOSSIMULATOR" : "IOS";
  const binary = simulator && existsSync(debug) ? debug : executable;
  if (binary !== executable)
    await checkAppleBinary(executable, target, minimum);
  await checkAppleBinary(binary, target, minimum, record, release);
  if (values.signed) checkSignature(path, mac);
  console.log(
    `${mac ? "macOS" : "iOS"} ${config.version}, minimum ${minimum}, ${build.target}, ${build.commit}${build.modified ? " (modified)" : ""}`,
  );
}

if (!positionals.length) {
  assert.ok(!values.signed, "Provide a signed .app bundle or .ipa export");
  console.log(
    await checkAppleWallet(
      root,
      site,
      readFileSync(join(site, walletBuildRecord)),
      mode,
    ),
  );
}
for (const path of positionals) {
  if (!path.endsWith(".ipa")) {
    await bundle(resolve(path));
    continue;
  }
  // Inspect the actual export, including any changes made during signing.
  assert.ok(values.signed, "Use --signed to verify an App Store export");
  const directory = await mkdtemp(join(tmpdir(), "seal-ipa-"));
  try {
    execFileSync("ditto", ["-x", "-k", resolve(path), directory]);
    const app = join(directory, "Payload", config.productName + ".app");
    assert.ok(existsSync(join(app, "Info.plist")), "Missing iOS app in export");
    await bundle(app);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
