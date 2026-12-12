import { resolve } from "node:path";
import { createServer as createVite } from "vite";

export async function startPositionWeb(config: () => unknown, port: number) {
  // Programmatic Vite startup bypasses the web package predev hook.
  await import("../build/build-proof-workers.ts");
  const vite = await createVite({
    configFile: resolve("apps/web/vite.config.ts"),
    root: resolve("apps/web"),
    server: {
      host: "127.0.0.1",
      port,
      strictPort: true,
      hmr: false,
      watch: null,
    },
    plugins: [
      {
        name: "position-local-assets",
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            const path = (req.url ?? "").split("?")[0];
            if (path === "/local-config.json") {
              res.setHeader("Content-Type", "application/json");
              res.end(JSON.stringify(config()));
              return;
            }
            next();
          });
        },
      },
    ],
  });
  await vite.listen();
  return vite;
}
