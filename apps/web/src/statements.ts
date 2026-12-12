/**
 * Account statements in the app (docs/guides/STATEMENTS.md): a report of this account's own
 * history that its owner chooses to share, built from the words and the chain on this device, and
 * the check a recipient runs with an RPC and no account. Nothing is sent anywhere but chain reads
 * and the screening list's download: the file is downloaded, as a PDF that carries the statement.
 */
import {
  PositionWallet,
  buildStatement,
  readStatementFile,
  rowsInScope,
  statementPdf,
  verifyStatement,
  type Statement,
  type StatementActivity,
  type StatementBuildStep,
  type StatementScope,
  type StatementScreeningList,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { plural, t } from "../../shared/i18n/core";
import { accountRpc } from "./rpc";
import { browserProve, memoStoreFor, poolHistoryFor } from "./seal-wallet";
import { loadHelpers, type StarkProgress } from "./stark-prover";
import { sealWalletStorage } from "./wallet-storage";
import type { Config, DeploymentCatalog, Session } from "./types";

/**
 * The SEAL app's deposit screening list (`/api/deposit-screening`: eth-labels' sanctioned, exploit
 * and phishing addresses), the one deposits are screened against. Undefined where the deployment
 * doesn't serve it (local and preview builds).
 */
export async function screeningList(
  request: typeof fetch = (...args) => fetch(...args),
): Promise<StatementScreeningList | undefined> {
  let response: Response;
  try {
    response = await request("/api/deposit-screening", { signal: AbortSignal.timeout(35_000) });
  } catch {
    return undefined;
  }
  if (!response.ok) return undefined;
  const snapshot = await response.json().catch(() => undefined);
  if (
    !snapshot ||
    !/^[0-9a-f]{40}$/.test(snapshot.revision) ||
    !Number.isSafeInteger(snapshot.checkedAt) ||
    !Array.isArray(snapshot.addresses) ||
    !snapshot.addresses.every((a: unknown) => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a))
  )
    return undefined;
  const listed = new Set<string>(snapshot.addresses);
  return {
    revision: snapshot.revision,
    checkedAt: snapshot.checkedAt,
    isListed: (address) => listed.has(address.toLowerCase()),
  };
}

const contractsOf = (config: Config) => ({
  intentAdapter: config.sealPool?.intentAdapter,
  rfqAdapter: config.sealPool?.rfqAdapter,
  convertAdapter: config.sealPool?.convertAdapter,
  depositAdapter: config.sealPool?.depositAdapter,
  depositAddressFactory: config.sealPool?.depositAddressFactory,
});

export interface StatementRequest {
  scope: StatementScope;
  audience?: string;
  reference?: string;
}
export interface MadeStatement {
  statement: Statement;
  activity: StatementActivity;
}

/**
 * Build the open account's statement. Its words never leave this device. The wallet reads the
 * account's state as saved and keeps what it learns in memory only: the app's own wallet stays the
 * one that saves.
 */
export async function makeStatement(
  config: Config,
  session: Session,
  request: StatementRequest,
  onProgress?: (step: StatementBuildStep, done?: number, total?: number) => void,
  onProof?: StarkProgress,
): Promise<MadeStatement> {
  const seal = config.sealPool;
  if (!seal) throw new Error(t("This network has no private pool."));
  const [helpers, memos, storage] = await Promise.all([
    loadHelpers(),
    memoStoreFor(config),
    sealWalletStorage(session, { chainId: config.chainId, pool: seal.pool }),
  ]);
  const wallet = new PositionWallet({
    chainId: BigInt(config.chainId),
    pool: seal.pool,
    deploymentBlock: seal.deploymentBlock,
    positions: seal.positions,
    adapters: {
      intent: seal.intentAdapter,
      rfq: seal.rfqAdapter,
      convert: seal.convertAdapter,
      deposit: seal.depositAdapter,
      depositAddressFactory: seal.depositAddressFactory,
    },
    rpc: accountRpc(config),
    words: storage.words,
    helpers: helpers as unknown as StarkHelpers,
    prove: browserProve(session, { onProof }),
    proofsVerifiedByProver: true,
    memos,
    history: poolHistoryFor(config),
    state: structuredClone(storage.state),
    save: async () => {},
  });
  return buildStatement(wallet, {
    ...request,
    address: wallet.paymentAddress(),
    contracts: contractsOf(config),
    screening: () => screeningList(),
    onProgress,
  });
}

export const statementFileName = (statement: Statement) =>
  `seal-statement-${new Date(statement.asOf.time * 1000).toISOString().slice(0, 10)}-${statement.scope.kind}.pdf`;

/** A made report in one line: how many entries, and what the screening found. */
export function reportSummary({ statement, activity }: MadeStatement) {
  const count = rowsInScope(activity, statement.scope).length;
  const entries = plural(count, "{count} entry", "{count} entries", { count });
  const checked = statement.screening?.addresses ?? [];
  if (!activity.fundingAddresses.length)
    return t("{entries} · no deposits, so no funding addresses to screen", { entries });
  if (!statement.screening) return t("{entries} · no screening list on this network", { entries });
  const listed = checked.filter((a) => a.listed).length;
  const addresses = plural(checked.length, "{count} funding address screened", "{count} funding addresses screened", {
    count: checked.length,
  });
  return listed
    ? t("{entries} · {addresses}: {listed} on the screening list", { entries, addresses, listed })
    : t("{entries} · {addresses}: none on the screening list", { entries, addresses });
}

/** The PDF a user sends: the statement printed, with the statement attached. */
export const statementPdfFile = (made: MadeStatement, config: Pick<Config, "chainName" | "sealPool">) =>
  statementPdf(made.statement, made.activity, {
    positions: config.sealPool?.positions ?? [],
    network: config.chainName,
  });

/** Save the statement's PDF to this device. */
export function downloadStatementPdf(made: MadeStatement, config: Pick<Config, "chainName" | "sealPool">) {
  const url = URL.createObjectURL(
    new Blob([statementPdfFile(made, config) as BlobPart], { type: "application/pdf" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = statementFileName(made.statement);
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export { readStatementFile };

/** The deployment of `statement` among the app's networks, if the app knows it. */
export function statementDeployment(
  catalog: DeploymentCatalog | undefined,
  statement: Pick<Statement, "deployment">,
) {
  return catalog?.deployments.find(
    (d) =>
      !d.preview &&
      d.sealPool &&
      String(d.chainId) === statement.deployment.chainId &&
      d.sealPool.pool.toLowerCase() === statement.deployment.pool,
  );
}

/**
 * Check `statement` against the chain of `deployment`, one of the app's networks: through its
 * RPC, or `rpcUrl` when the recipient gives their own.
 */
export async function checkStatement(statement: Statement, deployment: Config, rpcUrl?: string) {
  const seal = deployment.sealPool!;
  const { JsonRpcProvider } = await import("ethers");
  const own = rpcUrl?.trim();
  const provider = own
    ? new JsonRpcProvider(own, deployment.chainId, { staticNetwork: true, batchMaxCount: 1 })
    : accountRpc(deployment);
  const helpers = (await loadHelpers()) as unknown as StarkHelpers;
  return verifyStatement(statement, provider, {
    helpers,
    deployment: {
      chainId: BigInt(deployment.chainId),
      pool: seal.pool,
      deploymentBlock: seal.deploymentBlock,
      contracts: contractsOf(deployment),
    },
    screening: () => screeningList(),
    ...(own ? {} : { history: poolHistoryFor(deployment) }),
  });
}
