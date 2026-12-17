// The scripted smoke run (apps/native/README.md). Injected only when the app starts with
// SEAL_APP_SMOKE=1: once the page has loaded, check what an account needs from the web view,
// then prove through the page's own code (runBenchmarkProof: witnesses from the pinned WASM
// helpers, proofs through stark-prover.ts, which the app sends to the native prover, and the
// WASM verifier over the native proof), and hand the report to the shell.
// Synthetic inputs only. It opens no account and reads no chain.
(() => {
  if (window.top !== window.self) return;
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args);
  const waitFor = (test, ms) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = () => {
        if (test()) return resolve(true);
        if (Date.now() - started > ms) return reject(new Error("timed out"));
        setTimeout(poll, 100);
      };
      poll();
    });
  const openStore = () =>
    new Promise((resolve, reject) => {
      const request = indexedDB.open("seal-smoke", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("s");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("s", "readwrite");
        tx.objectStore("s").put(Date.now(), "k");
        tx.oncomplete = () => {
          db.close();
          resolve(true);
        };
        tx.onerror = () => reject(tx.error);
      };
    });
  window.addEventListener("load", async () => {
    const report = { checks: {} };
    const check = async (name, run) => {
      try {
        const value = await run();
        if (value === false) throw new Error("check returned false");
        report.checks[name] = { ok: true, value };
      } catch (error) {
        report.checks[name] = {
          ok: false,
          error: String(error?.message ?? error),
        };
      }
    };
    try {
      await check("origin", () => location.origin);
      await check("secureContext", () => {
        if (!window.isSecureContext) throw new Error("not a secure context");
        return true;
      });
      await check("webCrypto", async () => {
        await crypto.subtle.digest("SHA-256", new Uint8Array(1));
        return true;
      });
      await check("indexedDB", openStore);
      await check("localStorage", () => {
        localStorage.setItem("seal-smoke", "1");
        return localStorage.getItem("seal-smoke") === "1";
      });
      await check("workers", () => {
        if (typeof Worker !== "function") throw new Error("no web workers");
        return {
          worker: true,
          sharedWorker: typeof SharedWorker === "function",
        };
      });
      await check("rendered", () =>
        waitFor(
          () =>
            document.querySelector(
              ".app-shell:not(.app-shell-held) .account-signup .signup-create",
            )?.offsetHeight > 0,
          30000,
        ),
      );
      await check("nativeInfo", () => invoke("native_info"));
      if (report.checks.nativeInfo.value?.os === "ios")
        await check("refreshFeedback", () =>
          invoke("refresh_feedback", { intensity: 0.2 }),
        );
      await check("navigation", async () => {
        const { os } = report.checks.nativeInfo.value;
        const actions = document.querySelectorAll(".account-signup button");
        if (
          actions.length !== 3 ||
          Array.from(actions).some((button) => button.offsetHeight < 44) ||
          document.querySelector(".mobile-tabs, .topnav, .mac-sidebar")
        )
          throw new Error("missing or undersized signup action, or visible navigation");
        document.querySelector(".signup-sandbox").click();
        const phone = innerWidth <= 760;
        const selector = phone
          ? ".mobile-tabs button"
          : os === "macos" && innerWidth >= 1021
            ? ".mac-sidebar button"
            : ".topnav button";
        await waitFor(
          () => document.querySelector(selector)?.offsetHeight > 0,
          5000,
        );
        if (document.documentElement.scrollWidth > innerWidth + 1)
          throw new Error("page overflows the window");
        if (phone) {
          const tabs = Array.from(document.querySelectorAll(selector));
          if (
            tabs.length !== 4 ||
            tabs.some((tab) => tab.offsetWidth < 44 || tab.offsetHeight < 44)
          )
            throw new Error("missing or undersized tab");
        }
        return { os, width: innerWidth, height: innerHeight };
      });
      // Face ID or Touch ID: what the device offers (unlocking needs a person at the sensor).
      await check("biometrics", () => invoke("biometric_status"));
      // The account copies the app keeps: write, read back, list, delete. A made-up account.
      await check("accountCopies", async () => {
        const account = "0".repeat(40);
        const name = `seal-account-${account}-smoke-${Date.now()}.json`;
        const text = JSON.stringify({ smoke: true });
        await invoke("account_copy_write", { name, text });
        await invoke("account_copy_write", { name, text });
        let refused = false;
        await invoke("account_copy_write", { name, text: "other" }).catch(
          () => {
            refused = true;
          },
        );
        if (!refused) throw new Error("a copy was replaced");
        if ((await invoke("account_copy_read", { name })) !== text)
          throw new Error("read back differs");
        if (!(await invoke("account_copies")).includes(name))
          throw new Error("not listed");
        await invoke("account_copies_forget", { account, includeLegacy: true });
        if ((await invoke("account_copies")).includes(name))
          throw new Error("not deleted");
        await invoke("account_copy_read", { name: "../escape.json" }).then(
          () => {
            throw new Error("a path outside the folder was read");
          },
          () => {},
        );
        return true;
      });
      // Match the very same opaque URL as the UI, and wait until the native
      // side actually sees a populated file. Smoke mode removes it in tmp.
      await check("download", async () => {
        const url = URL.createObjectURL(
          new Blob(["seal smoke\n"], { type: "text/plain" }),
        );
        let result;
        const handler = window.__TAURI_INTERNALS__.transformCallback(
          ({ payload }) => {
            if (payload.url === url) result = payload.status;
          },
        );
        const event = "seal-export";
        const eventId = await invoke("plugin:event|listen", {
          event,
          handler,
          target: { kind: "Any" },
        });
        try {
          const link = document.createElement("a");
          link.href = url;
          link.download = "seal-smoke-download.txt";
          document.body.append(link);
          link.click();
          link.remove();
          await waitFor(() => result, 15000);
          if (result !== "completed") throw new Error("download failed");
          return result;
        } finally {
          URL.revokeObjectURL(url);
          await invoke("plugin:event|unlisten", { event, eventId });
          window.__TAURI_INTERNALS__.unregisterCallback(handler);
        }
      });
      const manifest = await (await fetch("/.vite/manifest.json")).json();
      // An injected script has no base URL of its own: import by the page's absolute URL.
      // The receive panel's QR code (AddressQr.tsx): the same encoder, a frame as long as an
      // address part, drawn to a data URL and loaded as an image.
      await check("qrCode", async () => {
        const entry = Object.keys(manifest).find((key) =>
          key.endsWith("/qrcode/lib/browser.js"),
        );
        const qr = (
          await import(new URL("/" + manifest[entry].file, location.href).href)
        ).default;
        const segments = [{ data: "SEAL_".padEnd(600, "x"), mode: "byte" }];
        const url = await qr.toDataURL(segments, {
          errorCorrectionLevel: "M",
          scale: 4,
          margin: 4,
        });
        await new Promise((resolve, reject) => {
          const image = new Image();
          image.onload = resolve;
          image.onerror = () => reject(new Error("the data URL did not load"));
          image.src = url;
        });
        return url.startsWith("data:image/png");
      });
      const bench = await import(
        new URL("/" + manifest["src/benchmark-proofs.ts"].file, location.href)
          .href
      );
      for (const [action, count] of [
        ["Send", 2],
        ["Withdraw", 1],
        ["Combine", 3],
      ])
        await check(`proof ${action} ${count}`, async () => {
          const run = await bench.runBenchmarkProof(
            action,
            count,
            () => {},
            new AbortController().signal,
          );
          return {
            computeMs: Math.round(run.computeMilliseconds),
            totalMs: Math.round(run.milliseconds),
            threads: run.threads,
          };
        });
    } catch (error) {
      report.error = String(error?.message ?? error);
    } finally {
      report.ok =
        !report.error && Object.values(report.checks).every((c) => c.ok);
      await invoke("smoke_report", { report });
    }
  });
})();
