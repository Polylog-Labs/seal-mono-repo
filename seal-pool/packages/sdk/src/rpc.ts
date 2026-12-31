import * as providers from "ethers";
import * as utils from "ethers";
import { boundedRpcTransport, RpcResponseError } from "./rpcBatch.js";
import { isRpcReadHeadLag, retryRpcReadHeadLag } from "./rpcLogRetry.js";

import { validateRpcPolicy, type RpcSafetyPolicy } from "./configValidation.js";
export { validateRpcPolicy, type RpcSafetyPolicy } from "./configValidation.js";

/** A block every qualified endpoint must agree on. */
type Checkpoint = { number: string; hash: string };
interface Header {
  number: string;
  hash: string;
  timestamp: string;
}
type Request = (url: string, method: string, params: unknown[]) => Promise<any>;
const hash = /^0x[\da-f]{64}$/i;

function sameBlock(a: Checkpoint, b: Checkpoint) {
  return (
    Number(a.number) === Number(b.number) &&
    a.hash.toLowerCase() === b.hash.toLowerCase()
  );
}

function rateLimited(error: unknown) {
  if (utils.isError(error, "SERVER_ERROR"))
    return error.response?.statusCode === 429;
  return (
    error instanceof RpcResponseError &&
    (error.code === 429 || /rate limit|too many requests/i.test(error.message))
  );
}

function temporaryRpcError(error: RpcResponseError, method: string) {
  if (
    error.code === 3 ||
    /revert/i.test(error.message) ||
    (typeof error.data === "string" && /^0x[\da-f]*$/i.test(error.data))
  )
    return false;
  return (
    isRpcReadHeadLag(method, error) ||
    // PublicNode's pruned-history code survives gateway message sanitization.
    // Treat missing history as an endpoint failure only for read requests.
    (/^eth_(get\w+|call)$/.test(method) &&
      (error.code === 4444 ||
        /pruned history unavailable/i.test(error.message))) ||
    // PublicNode also uses "invalid params" when a valid log range needs archive access.
    (method === "eth_getLogs" &&
      error.code === -32602 &&
      /^archive requests require a personal token\b/i.test(error.message)) ||
    rateLimited(error) ||
    error.code === -32005 ||
    /timed? out|temporarily unavailable/i.test(error.message)
  );
}

/** Ordered trusted RPCs, not a consensus/light client. No private keys or note data are sent. */
export class GuardedRpcProvider extends providers.JsonRpcProvider {
  private selected = 0;
  // Only in-flight work is shared. Completed checks have a bounded monotonic lifetime.
  private qualifications = new Map<number, Promise<void>>();
  private qualified = new Map<
    number,
    { checkedAt: number; expiresAt: number; head: number }
  >();
  private finalized?: Checkpoint;
  private observedHead = 0;
  private request: Request;
  private pendingReads = new Map<string, Promise<any>>();
  private activeRequests = 0;
  private waitingRequests: Array<() => void> = [];
  private endpointFailures = new Map<string, number>();

  /** Report failover without exposing endpoint URLs or credentials. */
  get usingFallback(): boolean {
    return this.selected !== 0;
  }

  /** A caller detected an inconsistent public history despite valid RPC replies. */
  retryWithNextEndpoint() {
    this.qualified.delete(this.selected);
    this.selected = (this.selected + 1) % this.urls.length;
  }

  constructor(
    private readonly urls: string[],
    private readonly expectedChainId: number,
    private readonly policy: RpcSafetyPolicy & { readTimeoutMs?: number },
    request?: Request,
  ) {
    // The send override performs its own chain checks and endpoint selection.
    super(urls[0], expectedChainId, {
      staticNetwork: true,
      batchMaxCount: 1,
      cacheTimeout: -1,
    });
    validateRpcPolicy(policy);
    if (
      !Number.isSafeInteger(expectedChainId) ||
      expectedChainId < 1 ||
      urls.length < 1 ||
      urls.length > 4 ||
      new Set(urls).size !== urls.length
    )
      throw new Error("Invalid RPC endpoint set");
    for (const endpoint of urls) {
      const url = new URL(endpoint);
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error("Invalid RPC endpoint");
    }
    const requestRaw: Request =
      request ??
      boundedRpcTransport(policy.requestTimeoutMs, policy.readTimeoutMs);
    this.request = (url, method, params) => {
      // Share only simultaneous reads, never a completed result or a broadcast.
      const key =
        /^(eth_(chainId|blockNumber|call|gasPrice|feeHistory|maxPriorityFeePerGas|get\w+)|net_version|web3_clientVersion)$/.test(
          method,
        )
          ? JSON.stringify([url, method, params])
          : undefined;
      const existing = key ? this.pendingReads.get(key) : undefined;
      if (existing) return existing;
      const generation = this.endpointFailures.get(url) ?? 0;
      // A chain check rides along with each read and is shared while in flight, so it adds at
      // most one request per endpoint: it never takes one of the reads' slots.
      const pending = this.limitedRequest(
        method === "eth_chainId",
        async () => {
          // Drain queued work to its fallback after an outage instead of making
          // every queued request wait through the same endpoint's timeout.
          if ((this.endpointFailures.get(url) ?? 0) !== generation)
            throw new Error("RPC endpoint temporarily unavailable");
          try {
            return await retryRpcReadHeadLag(method, () =>
              requestRaw(url, method, params),
            );
          } catch (error) {
            if (
              !(error instanceof RpcResponseError) ||
              temporaryRpcError(error, method)
            )
              this.endpointFailures.set(
                url,
                (this.endpointFailures.get(url) ?? 0) + 1,
              );
            throw error;
          }
        },
      ).finally(() => {
        if (key && this.pendingReads.get(key) === pending)
          this.pendingReads.delete(key);
      });
      if (key) this.pendingReads.set(key, pending);
      return pending;
    };
  }

  private async limitedRequest(exempt: boolean, run: () => Promise<any>) {
    if (exempt) return run();
    // A nine-asset refresh otherwise floods public RPCs with concurrent reads.
    if (this.activeRequests >= 8)
      await new Promise<void>((resolve) => this.waitingRequests.push(resolve));
    else this.activeRequests++;
    try {
      return await run();
    } finally {
      const next = this.waitingRequests.shift();
      if (next) next();
      else this.activeRequests--;
    }
  }

  private header(value: Header | null): Header {
    if (
      !value ||
      !hash.test(value.hash) ||
      !/^0x[\da-f]+$/i.test(value.number) ||
      !/^0x[\da-f]+$/i.test(value.timestamp) ||
      !Number.isSafeInteger(Number(value.number))
    )
      throw new Error("RPC returned an invalid block");
    return value;
  }

  private checkHead(value: Header) {
    const head = this.header(value);
    if (Number(head.number) + this.policy.maxHeadLagBlocks < this.observedHead)
      throw new Error("RPC is behind the observed chain head");
    if (
      this.policy.maxHeadAgeSeconds &&
      Math.abs(Date.now() / 1000 - Number(head.timestamp)) >
        this.policy.maxHeadAgeSeconds
    )
      throw new Error("RPC chain head is not fresh");
    this.observedHead = Math.max(this.observedHead, Number(head.number));
  }

  private historyCheckpoint(): Checkpoint {
    return (
      this.finalized ?? {
        number: utils.toQuantity(this.policy.checkpoint.number),
        hash: this.policy.checkpoint.hash,
      }
    );
  }

  private matchesHistory(expected: Checkpoint, actual: Header | null) {
    if (!sameBlock(expected, this.header(actual)))
      throw new Error("RPC disagrees with the accepted chain checkpoint");
  }

  private async checkHistory(url: string, expected = this.historyCheckpoint()) {
    this.matchesHistory(
      expected,
      await this.request(url, "eth_getBlockByNumber", [expected.number, false]),
    );
  }

  private async checkChain(url: string) {
    if (
      Number(await this.request(url, "eth_chainId", [])) !==
      this.expectedChainId
    )
      throw new Error("RPC chain identity changed");
  }

  private async qualify(index: number) {
    const url = this.urls[index];
    // These reads go out together, before any caller's read reaches this endpoint, and each
    // is checked in this order before use.
    const expected = this.historyCheckpoint();
    const [, checkpoint, latest, finalized] = await Promise.all([
      this.checkChain(url),
      this.request(url, "eth_getBlockByNumber", [expected.number, false]),
      this.request(url, "eth_getBlockByNumber", ["latest", false]),
      // Unsupported finality tags are allowed; the explicit checkpoint remains mandatory.
      this.request(url, "eth_getBlockByNumber", ["finalized", false]).catch(
        (error: unknown) => {
          if (!(error instanceof RpcResponseError)) throw error;
          return null;
        },
      ),
    ]);
    this.matchesHistory(expected, checkpoint);
    const head = this.header(latest);
    this.checkHead(head);
    // History was just checked against the checkpoint this qualification read.
    if (finalized) await this.acceptFinalized(url, finalized, expected);
    // Slow history/finality requests cannot extend the lifetime of an old head.
    this.checkHead(head);
    const checkedAt = performance.now();
    const remaining = this.policy.maxHeadAgeSeconds
      ? Math.max(
          0,
          this.policy.maxHeadAgeSeconds * 1000 -
            Math.abs(Date.now() - Number(head.timestamp) * 1000),
        )
      : 30_000;
    this.qualified.set(index, {
      checkedAt,
      expiresAt: checkedAt + Math.min(30_000, remaining),
      head: Number(head.number),
    });
  }

  private async ensureQualified(index: number, broadcast: boolean) {
    const cached = this.qualified.get(index);
    const now = performance.now();
    if (
      !broadcast &&
      cached &&
      now >= cached.checkedAt &&
      now < cached.expiresAt &&
      cached.head + this.policy.maxHeadLagBlocks >= this.observedHead
    )
      return;
    let pending = this.qualifications.get(index);
    if (!pending) {
      this.qualified.delete(index);
      pending = this.qualify(index);
      this.qualifications.set(index, pending);
    }
    try {
      await pending;
    } finally {
      if (this.qualifications.get(index) === pending)
        this.qualifications.delete(index);
    }
  }

  /** `checked` is the checkpoint the caller has just matched on `url`, if any. */
  private async acceptFinalized(
    url: string,
    value: Header,
    checked?: Checkpoint,
  ) {
    const head = this.header(value);
    if (Number(head.number) > this.observedHead)
      this.checkHead(
        await this.request(url, "eth_getBlockByNumber", ["latest", false]),
      );
    if (Number(head.number) > this.observedHead)
      throw new Error("Finalized head exceeds chain head");
    const height = Number(head.number);
    if (height < Number(this.historyCheckpoint().number)) return;
    const canonical = await this.request(url, "eth_getBlockByNumber", [
      head.number,
      false,
    ]);
    if (!sameBlock(head, this.header(canonical)))
      throw new Error("Noncanonical finalized head");

    // Another read can advance finality during either numbered lookup.
    // Match the current checkpoint before advancing it, with no await in between.
    for (;;) {
      const current = this.historyCheckpoint();
      if (height < Number(current.number)) return;
      if (height === Number(current.number)) {
        if (!sameBlock(head, current))
          throw new Error("Conflicting finalized history");
        return;
      }
      if (checked && sameBlock(checked, current)) {
        this.finalized = { number: head.number, hash: head.hash };
        return;
      }
      await this.checkHistory(url, current);
      checked = current;
    }
  }

  override async send(method: string, params: Array<any>): Promise<any> {
    const retryable =
      /^(eth_(chainId|accounts|blockNumber|call|estimateGas|gasPrice|feeHistory|maxPriorityFeePerGas|get\w+)|net_version|web3_clientVersion)$/.test(
        method,
      ) || method === "eth_sendRawTransaction";
    if (
      method === "eth_sendRawTransaction" &&
      utils.Transaction.from(params[0]).chainId !== BigInt(this.expectedChainId)
    )
      throw new Error("Signed transaction belongs to another chain");
    const attempts = Array.from(
      { length: retryable ? this.urls.length : 1 },
      (_, offset) => ({
        index: (this.selected + offset) % this.urls.length,
        delay: 0,
      }),
    );
    // A cold history scan can exhaust the only archive node's short-term quota.
    // Try all alternatives first, then requalify only throttled nodes.
    const delays = method === "eth_getLogs" ? [1000, 2500] : [];
    let failure: unknown;
    for (const { index, delay } of attempts) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      const url = this.urls[index];
      try {
        const broadcast =
          method === "eth_sendRawTransaction" ||
          method === "eth_sendTransaction";
        const chain = () => this.checkChain(url);
        // Qualification confirms the chain before a read first reaches an endpoint. After that a
        // read goes out with a fresh chain check and its answer is used only if the chain still
        // matches, one round trip instead of two. A broadcast waits for its chain check.
        if (broadcast) await chain();
        await this.ensureQualified(index, broadcast);
        if (index !== this.selected) await this.checkHistory(url);
        const result =
          method === "eth_chainId"
            ? (await chain(), utils.toQuantity(this.expectedChainId))
            : broadcast
              ? await this.request(url, method, params)
              : (
                  await Promise.all([
                    chain(),
                    this.request(url, method, params),
                  ])
                )[1];
        if (method === "eth_blockNumber") {
          const number = Number(result);
          if (
            !Number.isSafeInteger(number) ||
            number < 0 ||
            number + this.policy.maxHeadLagBlocks < this.observedHead
          )
            throw new Error("RPC returned an invalid or lagging head");
          this.observedHead = Math.max(this.observedHead, number);
        }
        if (method === "eth_getBlockByNumber" && params[0] === "latest")
          this.checkHead(result);
        if (
          method === "eth_getBlockByNumber" &&
          params[0] === "finalized" &&
          result
        )
          await this.acceptFinalized(url, result);
        this.selected = index;
        return result;
      } catch (error) {
        // A contract revert/invalid request is not an outage. Never shop endpoints for success.
        if (
          error instanceof RpcResponseError &&
          !temporaryRpcError(error, method)
        )
          throw error;
        this.qualifications.delete(index);
        this.qualified.delete(index);
        if (delays.length && rateLimited(error))
          attempts.push({ index, delay: delays.shift()! });
        failure = error;
      }
    }
    throw new Error(
      "No configured RPC passed chain, freshness and continuity checks",
      { cause: failure },
    );
  }
}
