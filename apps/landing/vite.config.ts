import { defineConfig } from "vite";
import { readFileSync, writeFileSync } from "node:fs";
import { relative, isAbsolute } from "node:path";
import { affectedBy } from "../../scripts/ci/affected.ts";
import { fileURLToPath } from "node:url";
import { LOCALES } from "../shared/i18n/core.ts";
import { page, pagePath } from "./pages.ts";
export default defineConfig({
  server: {
    host: "127.0.0.1",
    port: 5175,
    strictPort: true,
    fs: { allow: [fileURLToPath(new URL("../../", import.meta.url))] },
  },
  build: {
    rolldownOptions: {
      input: {
        home: fileURLToPath(new URL("./index.html", import.meta.url)),
        privacy: fileURLToPath(new URL("./privacy.html", import.meta.url)),
        support: fileURLToPath(new URL("./support.html", import.meta.url)),
        tos: fileURLToPath(new URL("./tos.html", import.meta.url)),
      },
    },
  },
  plugins: [
    {
      name: "seal-languages",
      configureServer(server) {
        server.middlewares.use(async (request, response, next) => {
          const path = request.url?.split("?")[0].replace(/(.)\/$/, "$1");
          const found = LOCALES.find(
            (entry) => pagePath(entry.locale) === path,
          );
          if (!found) return next();
          try {
            const html = readFileSync(
              new URL("./index.html", import.meta.url),
              "utf8",
            );
            response.setHeader("Content-Type", "text/html");
            response.end(
              page(
                await server.transformIndexHtml("/index.html", html),
                found.locale,
              ),
            );
          } catch (error) {
            next(error);
          }
        });
      },
      // Each language is a static page beside the English one, with the same scripts.
      writeBundle({ dir }) {
        const home = readFileSync(`${dir}/index.html`, "utf8");
        for (const { locale } of LOCALES)
          writeFileSync(
            `${dir}/${locale === "en" ? "index" : locale}.html`,
            page(home, locale),
          );
      },
    },
    {
      name: "seal-social-card",
      transformIndexHtml(html, context) {
        if (context.server)
          return html.replaceAll(
            "../web/public/",
            `/@fs${fileURLToPath(new URL("../web/public/", import.meta.url))}`,
          );
      },
      generateBundle() {
        const root = fileURLToPath(new URL("../../", import.meta.url));
        for (const id of this.getModuleIds()) {
          const input = id.split("?")[0];
          if (!isAbsolute(input) || input.includes("/node_modules/")) continue;
          const file = relative(root, input).split("\\").join("/");
          if (
            !file.startsWith("../") &&
            !affectedBy(file).sites.includes("landing")
          )
            this.error(
              `Landing imports ${file}. Include it in scripts/ci/affected.ts so it triggers a build.`,
            );
        }
        this.emitFile({
          type: "asset",
          fileName: "seal-social.png",
          source: readFileSync(
            new URL("../web/public/seal-social.png", import.meta.url),
          ),
        });
      },
    },
  ],
});
