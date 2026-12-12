import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { prerenderDocs } from "./prerender.ts";

export default defineConfig({
  server: { fs: { allow: [fileURLToPath(new URL("../", import.meta.url))] } },
  plugins: [prerenderDocs()],
  build: {
    chunkSizeWarningLimit: 1500,
  },
});
