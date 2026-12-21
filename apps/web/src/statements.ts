/**
 * Account statements in the app (docs/guides/STATEMENTS.md): a report of this account's own
 * history that its owner chooses to share, built from the words and the chain on this device, and
 * the check a recipient runs with an RPC and no account. Network requests are chain reads and,
 * on opted-in frontends, a download of the public list. The PDF is generated locally.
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
  type BuildStatementOptions,
  type StatementBuildStep,
  type StatementScope,
  type StarkHelpers,
} from "@seal-pool/sdk/stark";
import { GuardedRpcProvider } from "@seal-pool/sdk";
import { assertUnlocked } from "./storage";
import { downloadText } from "./files";
import { en, plural, t } from "../../shared/i18n/core";
import { statementScreening } from "./deposit-screening";
import { accountRpc, prunedHistory } from "./rpc";
import { browserProve, poolHistoryFor, walletMemoStore } from "./seal-wallet";
import { loadHelpers, type StarkProgress } from "./stark-prover";
import { sealWalletStorage } from "./wallet-storage";
import type { Config, DeploymentCatalog, Session } from "./types";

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

/** The SDK only requests receipts, senders and timestamps for events already seen in the pool. */
function missingRecord(error: unknown) {
  return (
    error instanceof Error &&
    /^The RPC doesn’t have (?:transaction 0x[\da-f]{64}|block \d+)$/i.test(error.message)
  );
}

function missingHistory(error: unknown) {
  return (
    missingRecord(error) ||
    prunedHistory(error) ||
    (error instanceof Error && prunedHistory(error.cause))
  );
}

/** A public node can serve the head but intermittently miss an older log page or receipt.
 * Repeat only the read phase, through the same wallet RPC and its chain checks. */
export async function buildWithHistory(
  session: Session,
  wallet: PositionWallet,
  options: BuildStatementOptions,
) {
  const delays = [500, 1200, 2500];
  for (let attempt = 0; ; attempt++) {
    assertUnlocked(session);
    let reading = false;
    try {
      return await buildStatement(wallet, {
        ...options,
        onProgress(step, done, total) {
          reading = step === "chain";
          options.onProgress?.(step, done, total);
        },
      });
    } catch (error) {
      if (!reading || attempt === delays.length || !missingHistory(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      // A null receipt or block counts as a successful RPC reply, so the guard hasn't
      // already tried the other endpoints as it does for a pruned-history error.
      const { rpc } = wallet.options;
      if (rpc instanceof GuardedRpcProvider && missingRecord(error)) rpc.retryWithNextEndpoint();
    }
  }
}

/** Only known wallet messages can be shown verbatim. RPC errors can contain private URLs. */
export function statementFailure(error: unknown, step?: StatementBuildStep) {
  const message = error instanceof Error ? error.message : "";
  if (
    [
      "This network has no private pool.",
      "That SEAL address isn’t this account’s",
      "This private account is locked. Reconnect before continuing.",
      "A key proof needs an ordinary note in this report. Include a deposit or a claimed payment.",
      "A key proof does not verify",
      "A key proof names another nullifier than the note’s",
    ].includes(message)
  )
    return message;
  if (step === "proving")
    return en("Couldn’t create the proof on this device. Try a shorter date range.");
  if (!step || step === "screening")
    return en("Couldn’t prepare the report. Try again in a moment.");
  if (missingHistory(error))
    return en(
      "Your RPC didn’t return the full history for this report. Try again or choose another RPC in Settings.",
    );
  return en("Couldn’t read the chain to make your report. Check your connection, then try again.");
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
  if (!seal) throw new Error("This network has no private pool.");
  const [helpers, storage] = await Promise.all([
    loadHelpers(),
    sealWalletStorage(session, { chainId: config.chainId, pool: seal.pool }),
  ]);
  const memos = walletMemoStore(config);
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
  return buildWithHistory(session, wallet, {
    ...request,
    address: wallet.paymentAddress(),
    contracts: contractsOf(config),
    screening: statementScreening,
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
  if (!statement.screening) return [entries, t("No screening in this statement")].join(" · ");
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
  return downloadText(
    statementFileName(made.statement),
    statementPdfFile(made, config),
    "application/pdf",
  );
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
    screening: statementScreening,
    ...(own ? {} : { history: poolHistoryFor(deployment) }),
  });
}
