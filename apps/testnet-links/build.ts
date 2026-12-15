// These two builds share no router, endpoints, public directory or output directory.
import { build } from "vite";
import { fileURLToPath } from "node:url";
for (const page of ["operator", "tester"]) {
  await build({
    root: fileURLToPath(new URL(page, import.meta.url)),
    publicDir: false,
    configFile: false,
    envDir: false,
    build: {
      outDir: fileURLToPath(new URL("dist/" + page, import.meta.url)),
      emptyOutDir: true,
    },
  });
}
await build({
  configFile: false,
  publicDir: false,
  envDir: false,
  build: {
    ssr: fileURLToPath(new URL("../web/src/seal-payments.ts", import.meta.url)),
    outDir: fileURLToPath(new URL("dist/codec", import.meta.url)),
    emptyOutDir: true,
    rolldownOptions: { output: { entryFileNames: "links.mjs" } },
  },
});
