/** Run the local smoke build in a dedicated simulator and verify it stays healthy. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { sha256Hex } from "../../lib/deploy-plan.ts";

const device = process.argv[2];
assert.ok(
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(device ?? ""),
  "Pass a dedicated simulator UDID",
);
const bundle = resolve(
  "target/xcode-iphonesimulator/Build/Products/debug-iphonesimulator/SEAL.app",
);
const id = JSON.parse(
  readFileSync("src-tauri/tauri.conf.json", "utf8"),
).identifier;
const record = readFileSync(join(bundle, "seal-build-inputs.json"));
assert.equal(JSON.parse(record.toString()).target, "testnet");
const expected = "seal-app-record:" + sha256Hex(record) + ":smoke";

function simctl(command: string, ...args: string[]) {
  return execFileSync("xcrun", ["simctl", command, device, ...args], {
    encoding: "utf8",
  }).trim();
}

simctl("bootstatus", "-b");
simctl("install", bundle);
const data = simctl("get_app_container", id, "data");
const path = join(data, "tmp", "seal-smoke.json");
rmSync(path, { force: true });
const started = execFileSync(
  "xcrun",
  ["simctl", "launch", "--terminate-running-process", device, id],
  {
    encoding: "utf8",
    env: { ...process.env, SIMCTL_CHILD_SEAL_APP_SMOKE: "1" },
  },
);
const pid = Number(started.match(/: (\d+)\s*$/)?.[1]);
assert.ok(Number.isSafeInteger(pid) && pid > 0, "Simulator launch failed");

// Simulator processes have host PIDs. Signal 0 checks existence without
// delivering a signal. An abort just after writing a passing report must fail.
function running() {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

try {
  const deadline = Date.now() + 120_000;
  while (!existsSync(path)) {
    assert.ok(running(), "SEAL exited before reporting");
    assert.ok(Date.now() < deadline, "No smoke report within two minutes");
    await wait(500);
  }
  const report = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(report.checks.nativeInfo.value.os, "ios");
  assert.equal(report.checks.nativeInfo.value.build, expected);
  assert.ok(report.checks.refreshFeedback?.ok, "Missing refresh feedback");
  for (const proof of ["Send 2", "Withdraw 1", "Combine 3"])
    assert.ok(report.checks["proof " + proof]?.ok, "Missing proof " + proof);
  assert.ok(report.ok, "Smoke checks failed. See " + path);
  await wait(2_000);
  assert.ok(running(), "SEAL exited after reporting");
  console.log(
    "Passed",
    Object.keys(report.checks).length,
    "checks in the iOS simulator",
  );
} finally {
  if (running()) simctl("terminate", id);
}
