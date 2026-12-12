import { afterEach, expect, it, vi } from "vitest";
import sepolia from "../test-support/sepolia-config.json";
import ethereum from "../public/preview-config.json";
import {
  loadSandboxCatalog,
  selectAccountDeployment,
  validateCatalog,
} from "./config";
import { initialAppPath } from "./network";

afterEach(() => vi.unstubAllGlobals());

it("explicit Sepolia routes override stale remembered Ethereum settings", () => {
  vi.stubGlobal("localStorage", { getItem: () => "preview-ethereum" });
  const catalog = validateCatalog(sepolia);
  expect(selectAccountDeployment(catalog, "?network=sepolia").chainId).toBe(
    11155111,
  );
  expect(
    selectAccountDeployment(catalog, `?deployment=${sepolia.deploymentId}`)
      .pool,
  ).toBe(sepolia.pool);
  expect(() => selectAccountDeployment(catalog, "?network=base")).toThrow(
    "not available",
  );
  expect(() =>
    selectAccountDeployment(catalog, "?deployment=retired-testnet"),
  ).toThrow("no longer");
});

it("account selection remains explicit when browser storage is blocked", () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("Blocked");
    },
  });
  expect(
    selectAccountDeployment(validateCatalog(sepolia), "?network=sepolia")
      .chainId,
  ).toBe(11155111);
});

it("old Base sandbox links and demo payment links use only Ethereum", () => {
  expect(initialAppPath("/sandbox", "?network=base", "#pool")).toBe(
    "/sandbox?network=ethereum#pool",
  );
  expect(initialAppPath("/app", "?network=base", "#demo-request=example")).toBe(
    "/sandbox?network=ethereum#demo-request=example",
  );
  expect(
    initialAppPath("/", "?network=sepolia", "#request=example"),
  ).toBeUndefined();
});

it("an /app payment link moves to the root with its query and fragment unchanged", () => {
  const search = "?deployment=sepolia-test%2D1&x=a%20b&x=&empty";
  const hash = "#claim=AbC-_09%2F%3D%3Fz?y=1#again";
  for (const path of ["/app", "/app/"])
    expect(initialAppPath(path, search, hash)).toBe("/" + search + hash);
  expect(initialAppPath("/app", "", "")).toBe("/");
  expect(initialAppPath("/app", "", "#send=seal.x")).toBe("/#send=seal.x");
  // The app's own address, and the paths it does not own, stay as they are.
  for (const path of ["/", "/verify", "/apps", "/app/send", "/application"])
    expect(initialAppPath(path, search, hash)).toBeUndefined();
});

it("a wrong-chain demo configuration is rejected instead of opening a Base sandbox", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () => new Response(JSON.stringify({ ...ethereum, chainId: 8453 })),
    ),
  );
  await expect(
    loadSandboxCatalog(new AbortController().signal),
  ).rejects.toThrow();
});
