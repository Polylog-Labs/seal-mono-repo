import { fileURLToPath } from "node:url";
import { Inventory } from "./inventory.ts";
import { site } from "./http.ts";

export function tester(inventory: Inventory, origin: string) {
  return site({
    origin,
    assets: fileURLToPath(new URL("../dist/tester", import.meta.url)),
    api(method, path, { token, until, nonces }) {
      const now = Date.now();
      if (method === "GET" && path === "/api/status")
        return inventory.status(now);
      if (method === "POST" && path === "/api/challenge")
        return inventory.challenge(token, now);
      if (method === "POST" && path === "/api/redeem")
        return inventory.redeem(token, until, nonces, now);
    },
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  const port = Number(process.env.PORT ?? 4180);
  const origin = process.env.ORIGIN ?? "http://127.0.0.1:" + port;
  const inventory = new Inventory(
    process.argv[2],
    Number(process.env.WORK_BITS ?? 15),
  );
  tester(inventory, origin).listen(port, "127.0.0.1", () =>
    console.log("Sepolia tester at", origin),
  );
}
