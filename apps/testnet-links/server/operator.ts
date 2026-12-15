import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider } from "ethers";
import { site } from "./http.ts";
import { Problem } from "./inventory.ts";
import {
  account,
  checkNetwork,
  configured,
  directory,
  fund,
  quote,
  rpcUrl,
  status,
  type Offer,
  type Deployment,
} from "./funding.ts";
import { randomUUID } from "node:crypto";

const file = fileURLToPath(import.meta.url);

export function operator(
  dir: string,
  deployment: Deployment,
  url: string,
  port: number,
) {
  const rpc = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
  const { pool } = deployment;
  account(dir, pool);
  let working = false,
    failed = false;
  let approved: { id: string; until: number; offer: Offer } | undefined;
  const server = site({
    origin: "http://127.0.0.1:" + port,
    assets: fileURLToPath(new URL("../dist/operator", import.meta.url)),
    async api(method, path, data) {
      if (method === "GET" && path === "/api/status")
        return { ...status(dir, pool), working, failed };
      if (method !== "POST") return;
      if (working || status(dir, pool).complete)
        throw new Problem(409, "This campaign has already started.");
      if (path === "/api/preview") {
        await checkNetwork(rpc, deployment);
        const view = await quote(rpc, dir, deployment, data);
        const id = randomUUID();
        approved = view.canFund
          ? { id, until: Date.now() + 120_000, offer: view.offer }
          : undefined;
        return { ...view, id };
      }
      if (path === "/api/fund") {
        if (!approved || approved.id !== data.id || Date.now() > approved.until)
          throw new Problem(
            409,
            "Review the amount and current fee estimate again.",
          );
        const offer = approved.offer;
        approved = undefined;
        failed = false;
        working = true;
        // Proving runs separately so this page keeps showing confirmed progress.
        const child = fork(file, ["prepare"], {
          stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        child.once("error", () => {
          failed = true;
          working = false;
        });
        child.once("exit", (code) => {
          failed = code !== 0;
          working = false;
        });
        child.send({ dir, deployment, url, offer });
        return { started: true };
      }
    },
  });
  server.once("close", () => rpc.destroy());
  return server;
}

if (process.argv[1] === file) {
  process.umask(0o077);
  if (process.argv[2] === "prepare" && process.send) {
    process.once("message", async ({ dir, deployment, url, offer }) => {
      const rpc = new JsonRpcProvider(url, undefined, { cacheTimeout: -1 });
      try {
        await fund(dir, rpc, deployment, offer);
      } catch {
        process.exitCode = 1;
      } finally {
        rpc.destroy();
        process.disconnect();
      }
    });
  } else {
    const port = 4179;
    operator(directory, configured as Deployment, rpcUrl, port).listen(
      port,
      "127.0.0.1",
      () => console.log("Private Sepolia operator at http://127.0.0.1:4179"),
    );
  }
}
