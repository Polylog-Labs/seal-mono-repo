export {};
const get = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const asset = get<HTMLSelectElement>("asset"),
  count = get<HTMLInputElement>("count"),
  amount = get<HTMLInputElement>("amount"),
  hours = get<HTMLInputElement>("hours");
const review = get("review"),
  start = get<HTMLButtonElement>("confirm"),
  preview = get<HTMLButtonElement>("preview"),
  notice = get("status");
const form = get<HTMLFormElement>("settings"),
  progress = get<HTMLProgressElement>("progress");
let quoteId = "";
async function call(path: string, body?: object) {
  const reply = await fetch("/api/" + path, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    credentials: "omit",
    ...(body
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const result = await reply.json();
  if (!reply.ok) throw new Error(result.message);
  return result;
}
function update(completed: number, total: number) {
  progress.max = total;
  progress.value = completed;
  get("prepared").textContent = completed + " / " + total;
}
function error(e: unknown) {
  notice.textContent =
    e instanceof Error ? e.message : "Check the local operator.";
}
async function refresh() {
  try {
    const state = await call("status");
    get("address").textContent = state.address;
    get("pool").textContent = state.pool;
    if (state.offer) {
      asset.value = state.offer.asset;
      count.value = String(state.offer.count);
      amount.value = state.offer.amount;
      hours.value = String(
        Math.max(0, Math.ceil((state.offer.expires - Date.now()) / 3600000)),
      );
      asset.disabled = count.disabled = amount.disabled = hours.disabled = true;
    }
    update(state.prepared, Number(count.value));
    form.hidden = state.complete || state.working;
    if (state.complete) {
      notice.textContent = "All transfers confirmed.";
      get("next").textContent =
        "Inventory is ready. Serve inventory.sqlite separately. Keep the account file on this machine.";
    } else if (state.working) {
      notice.textContent =
        "Preparing links. Each transfer needs a proof and confirmation.";
      setTimeout(refresh, 2000);
    } else {
      if (state.failed || state.offer) {
        preview.textContent = "Review and resume";
        notice.textContent = state.awaiting
          ? "Waiting for a previous transaction. Check it on Sepolia before resuming."
          : "Check the balance and fees before continuing.";
        start.textContent = "Confirm and resume";
      }
      preview.disabled = false;
    }
  } catch (e) {
    error(e);
  }
}
form.oninput = () => {
  review.hidden = true;
  quoteId = "";
  update(0, Number(count.value) || 50);
};
form.onsubmit = async (event) => {
  event.preventDefault();
  preview.disabled = true;
  review.hidden = true;
  notice.textContent = "Checking Sepolia…";
  const request = {
    asset: asset.value,
    count: Number(count.value),
    amount: amount.value,
    hours: Number(hours.value),
  };
  try {
    const result = await call("preview", request);
    if (
      request.asset !== asset.value ||
      request.count !== Number(count.value) ||
      request.amount !== amount.value ||
      request.hours !== Number(hours.value)
    )
      return;
    get("total").textContent =
      result.offer.count +
      (result.offer.count === 1 ? " link · " : " links · ") +
      result.total +
      " test " +
      result.offer.asset;
    get("token").textContent = result.offer.token;
    for (const field of ["balance", "required"])
      get(field).textContent = result[field] + " test " + result.offer.asset;
    for (const field of ["gasBalance", "budget"])
      get(field).textContent = result[field] + " Sepolia ETH";
    get("expires").textContent = new Date(
      result.offer.expires,
    ).toLocaleString();
    get("hint").textContent = result.canFund
      ? "Confirm to sign and send the Sepolia transactions."
      : "Top up the address above and review again.";
    start.hidden = !result.canFund;
    review.hidden = false;
    quoteId = result.id;
    notice.textContent = "";
  } catch (e) {
    error(e);
  } finally {
    preview.disabled = false;
  }
};
start.onclick = async () => {
  start.disabled = true;
  review.hidden = true;
  preview.disabled = true;
  try {
    await call("fund", { id: quoteId });
    await refresh();
  } catch (e) {
    error(e);
    preview.disabled = false;
  } finally {
    start.disabled = false;
  }
};
void refresh();
