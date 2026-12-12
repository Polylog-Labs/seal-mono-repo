// The reference solver's custody assumption, checked against a deployment.
//
// `SealRouteSolver` is permissionless and runs caller-chosen calls with its own authority, then pays
// the caller every remaining unit of each fill's tokens. It does not enforce a starting balance: it is
// safe only while its address holds no persistent balance, no standing approval and no role
// (SECURITY.md). A deployment or install check confirms that assumption at a block; a fill leaves the
// same state behind.

/** Reads one view. Every check goes through this, so a caller pins its block and its endpoint. */
export type ViewReader = (
  address: string,
  signature: string,
  args: unknown[],
) => Promise<unknown>;

export type SolverCustody = {
  solver: string;
  /** The intent adapter the solver fills through: the only contract it approves, and only inside a fill. */
  adapter: string;
  /** Tokens of the deployment's positions. */
  tokens: string[];
  /** Protocol contracts and authorities that must never approve the solver: pool, adapters, vaults, pool manager. */
  holders: string[];
  /** Addresses that carry a role; the solver must be none of them. */
  roles: Record<string, string>;
};

const lower = (value: string) => value.toLowerCase();

/** Every way the solver departs from its custody assumption; empty when it holds nothing. */
export async function solverCustodyProblems(
  read: ViewReader,
  nativeBalance: (address: string) => Promise<bigint>,
  custody: SolverCustody,
): Promise<string[]> {
  const problems: string[] = [];
  const solver = lower(custody.solver);
  for (const [role, holder] of Object.entries(custody.roles))
    if (holder && lower(holder) === solver)
      problems.push(`SealRouteSolver ${custody.solver} is the ${role}`);
  if ((await nativeBalance(custody.solver)) !== 0n)
    problems.push(`SealRouteSolver ${custody.solver} holds ETH`);
  for (const token of custody.tokens) {
    const balance = BigInt(
      (await read(token, "function balanceOf(address) view returns (uint256)", [
        custody.solver,
      ])) as bigint,
    );
    if (balance !== 0n)
      problems.push(
        `SealRouteSolver ${custody.solver} holds ${balance} of ${token}`,
      );
    const allowance = BigInt(
      (await read(
        token,
        "function allowance(address,address) view returns (uint256)",
        [custody.solver, custody.adapter],
      )) as bigint,
    );
    if (allowance !== 0n)
      problems.push(
        `SealRouteSolver ${custody.solver} leaves the intent adapter an allowance of ${allowance} of ${token}`,
      );
    for (const holder of custody.holders) {
      const granted = BigInt(
        (await read(
          token,
          "function allowance(address,address) view returns (uint256)",
          [holder, custody.solver],
        )) as bigint,
      );
      if (granted !== 0n)
        problems.push(
          `${holder} approves SealRouteSolver ${custody.solver} for ${granted} of ${token}`,
        );
    }
  }
  return problems;
}
