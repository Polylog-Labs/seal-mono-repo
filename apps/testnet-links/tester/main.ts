import { parts, type Campaign, type Challenge } from "../work.ts";

const get = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const start = get<HTMLButtonElement>("start");
const cancel = get("cancel");
const claim = get<HTMLAnchorElement>("claim");
const forget = get("clear");
const bar = get<HTMLProgressElement>("progress");
const notice = get("status");
let key = "",
  token = "";
let abort: AbortController | undefined;
let worker: Worker | undefined;
let available = false;

async function request<T>(
  path: string,
  data?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/" + path, {
    method: data ? "POST" : "GET",
    signal,
    cache: "no-store",
    credentials: "omit",
    ...(data
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(data),
        }
      : {}),
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.message || "Please retry.");
  return value;
}

function present(link: string) {
  if (!/^https:\/\/app\.sealpool\.app\/#claim=[A-Za-z0-9_-]+$/.test(link))
    throw new Error("The payment link is unavailable.");
  start.hidden = true;
  cancel.hidden = true;
  bar.hidden = true;
  claim.href = link;
  claim.hidden = forget.hidden = false;
  get("state").textContent = "Your link is ready";
  get("description").textContent =
    "Anyone with this link can spend it. This tab can reopen it until you forget it or the test ends.";
  notice.textContent = "";
}

function stop() {
  abort?.abort();
  abort = undefined;
  worker?.terminate();
  worker = undefined;
  cancel.hidden = bar.hidden = true;
  start.hidden = false;
  start.disabled = false;
}

function unavailable() {
  start.hidden = true;
  get("state").textContent = "No links left";
  get("description").textContent =
    "Ask your inviter about the next round of testing.";
}

async function load() {
  start.disabled = true;
  try {
    const info = await request<Campaign>("status");
    key = "seal-sepolia-" + info.id;
    available = info.remaining > 0;
    get("amount").textContent = info.amount + " test " + info.asset;
    get("stock").textContent =
      info.remaining + " of " + info.count + " links left";
    get("expiry").textContent =
      "Claim by " + new Date(info.expires).toLocaleString();
    token = sessionStorage.getItem(key) ?? "";
    if (Date.now() >= info.expires) {
      sessionStorage.removeItem(key);
      unavailable();
      get("state").textContent = "This test has ended";
      return;
    }
    if (token) {
      const prior = await request<Challenge | { link: string }>("challenge", {
        token,
      });
      if ("link" in prior) return present(prior.link);
    }
    if (!available) return unavailable();
    start.disabled = false;
    start.onclick = begin;
  } catch {
    if (key && !available) return unavailable();
    notice.textContent =
      "Could not check for a link. Allow tab storage and retry.";
    start.textContent = "Retry";
    start.disabled = false;
    start.onclick = () => location.reload();
  }
}

async function begin() {
  const attempt = new AbortController();
  abort = attempt;
  start.hidden = true;
  cancel.hidden = false;
  notice.textContent = "Checking availability…";
  function failed(message: string) {
    if (attempt.signal.aborted) return;
    stop();
    start.textContent = "Retry";
    notice.textContent = message;
  }
  try {
    if (!token) {
      token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    }
    sessionStorage.setItem(key, token);
    const challenge = await request<Challenge | { link: string }>(
      "challenge",
      { token },
      attempt.signal,
    );
    if (attempt.signal.aborted) return;
    if ("link" in challenge) return present(challenge.link);
    bar.value = 0;
    bar.max = parts;
    bar.hidden = false;
    notice.textContent = "Solving in this tab…";
    worker = new Worker(new URL("./worker.ts", import.meta.url), {
      type: "module",
    });
    worker.onerror = () => failed("Could not finish the puzzle. Try again.");
    worker.onmessage = async ({ data }) => {
      if (attempt.signal.aborted) return;
      if ("done" in data) {
        bar.value = data.done;
        return;
      }
      worker?.terminate();
      cancel.hidden = true;
      notice.textContent = "Getting your link…";
      try {
        const answer = await request<{ link: string }>(
          "redeem",
          { token, until: challenge.until, nonces: data.nonces },
          attempt.signal,
        );
        present(answer.link);
      } catch {
        failed("Could not receive your link. Retry to check the same request.");
      }
    };
    worker.postMessage(challenge);
  } catch {
    failed(
      "The challenge is unavailable. Retry or refresh to check for remaining links.",
    );
  }
}
cancel.onclick = () => {
  stop();
  notice.textContent = "Puzzle cancelled.";
};
forget.onclick = () => {
  if (!confirm("Forget this link? You will lose access to it from this tab."))
    return;
  sessionStorage.removeItem(key);
  claim.removeAttribute("href");
  location.reload();
};
window.addEventListener("pagehide", stop);
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
void load();
