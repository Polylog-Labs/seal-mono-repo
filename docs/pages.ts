// The docs have three tabs, each with its own sidebar. A sidebar holds titled groups of pages,
// and a page may fold child pages under it. Every page appears in exactly one sidebar.
type Entry = {
  id: string;
  label: string;
  source: string;
  path: string;
  children: Entry[];
  /** A file the sidebar links to directly, not a rendered page. */
  file?: true;
};
const page = (
  id: string,
  label: string,
  source: string,
  path: string,
  children: Entry[] = [],
): Entry => ({ id, label, source, path, children });
const reference = (
  id: string,
  label: string,
  source: string,
  slug: string,
  children: Entry[] = [],
) => page(id, label, source, `/protocol/${slug}/`, children);
// The white paper is published as its PDF only (`public/whitepaper.pdf`, built from
// protocol/WHITEPAPER.tex); its Markdown copy stays in the repository.
const file = (id: string, label: string, path: string): Entry => ({
  id,
  label,
  source: "",
  path,
  children: [],
  file: true,
});

export const tabs = [
  {
    id: "use",
    title: "Use SEAL",
    groups: [
      {
        title: "Overview",
        pages: [
          page("README", "What is SEAL?", "README.md", "/"),
          page("PRINCIPLES", "Principles", "PRINCIPLES.md", "/principles/"),
          page(
            "COMPARE",
            "How SEAL Compares",
            "guides/COMPARE.md",
            "/compare/",
          ),
          page("CROPS", "CROPS & Walk-away Test", "guides/CROPS.md", "/crops/"),
        ],
      },
      {
        title: "Get started",
        pages: [
          page(
            "GETTING_STARTED",
            "Quickstart",
            "guides/GETTING_STARTED.md",
            "/getting-started/",
          ),
          page(
            "AGENT_CLI",
            "SEAL for agents",
            "guides/AGENT_CLI.md",
            "/agents/",
          ),
          page(
            "APP_TOUR",
            "Tour of the App",
            "guides/APP_TOUR.md",
            "/app-tour/",
          ),
          page(
            "NETWORKS",
            "Networks & Assets",
            "guides/NETWORKS.md",
            "/networks/",
          ),
        ],
      },
      {
        title: "Concepts",
        pages: [
          page(
            "HOW_IT_WORKS",
            "How SEAL Works",
            "guides/HOW_IT_WORKS.md",
            "/how-it-works/",
          ),
          page("ZKINTENTS", "zkIntents", "guides/ZKINTENTS.md", "/zkintents/"),
          page("PRIVACY", "Privacy", "guides/PRIVACY.md", "/privacy/"),
          page(
            "POST_QUANTUM",
            "Post-quantum Security",
            "guides/POST_QUANTUM.md",
            "/post-quantum/",
          ),
        ],
      },
      {
        title: "Guides",
        pages: [
          page("DEPOSIT", "Deposit", "guides/DEPOSIT.md", "/deposit/"),
          page("EARN", "Earn", "guides/EARN.md", "/earn/"),
          page("SEND", "Send & Receive", "guides/SEND.md", "/send-receive/"),
          page("SWAP", "Swap", "guides/SWAP.md", "/swap/"),
          page("WITHDRAW", "Withdraw", "guides/WITHDRAW.md", "/withdraw/"),
        ],
      },
      {
        title: "Your account",
        pages: [
          page(
            "RECOVERY",
            "Backup & Recovery",
            "guides/RECOVERY.md",
            "/backup-recovery/",
            [
              page(
                "BACKUP",
                "Automatic Backup",
                "guides/BACKUP.md",
                "/automatic-backup/",
              ),
            ],
          ),
          page(
            "STATEMENTS",
            "Proof of Funds",
            "guides/STATEMENTS.md",
            "/account-statements/",
          ),
        ],
      },
      {
        title: "Reference",
        pages: [
          page("FEES", "Fees & Costs", "guides/FEES.md", "/fees-costs/"),
          page(
            "RISKS_SECURITY",
            "Risks & Security",
            "guides/RISKS_SECURITY.md",
            "/risks-security/",
          ),
          page(
            "LEGAL",
            "Legal & Risk Information",
            "security/LEGAL.md",
            "/legal/",
          ),
        ],
      },
    ],
  },
  {
    id: "build",
    title: "Build",
    groups: [
      {
        title: "Overview",
        pages: [
          reference(
            "ARCHITECTURE",
            "Architecture",
            "protocol/ARCHITECTURE.md",
            "architecture",
            [
              reference(
                "SPEC",
                "Protocol Specification",
                "protocol/SPEC.md",
                "specification",
              ),
              file("WHITEPAPER", "White Paper (PDF)", "/whitepaper.pdf"),
            ],
          ),
          reference(
            "INTEGRATION",
            "Build on SEAL",
            "INTEGRATION.md",
            "integration",
            [
              reference(
                "ACCOUNT_CLIENT",
                "Account Client",
                "protocol/ACCOUNT_CLIENT.md",
                "account-client",
              ),
            ],
          ),
          reference(
            "DEVELOPER_REFERENCE",
            "Developer Reference",
            "protocol/DEVELOPER_REFERENCE.md",
            "developer-reference",
          ),
        ],
      },
      {
        title: "Core protocol",
        pages: [
          reference(
            "STATE_NOTES",
            "State & Notes",
            "protocol/STATE_NOTES.md",
            "state-notes",
            [
              reference(
                "ACCOUNT_STATE",
                "Account State & Recovery",
                "protocol/ACCOUNT_STATE.md",
                "account-state",
              ),
              reference(
                "TRANSFER_DELIVERY",
                "Transfer Delivery",
                "protocol/TRANSFER_DELIVERY.md",
                "transfer-delivery",
              ),
            ],
          ),
          reference(
            "KEYS",
            "Keys & Recovery Hints",
            "protocol/KEYS.md",
            "keys",
          ),
          reference("CIRCUITS", "Circuits", "protocol/CIRCUITS.md", "circuits"),
          reference(
            "PROVING",
            "Proof Generation",
            "protocol/PROVING.md",
            "proving",
            [
              reference(
                "ARTIFACTS",
                "Circuit Artifacts",
                "operations/ARTIFACTS.md",
                "artifacts",
              ),
            ],
          ),
          reference(
            "CONTRACTS",
            "Contracts",
            "protocol/CONTRACTS.md",
            "contracts",
            [
              reference(
                "FEE_POLICY",
                "Protocol Fee Policy",
                "protocol/FEE_POLICY.md",
                "fee-policy",
              ),
            ],
          ),
        ],
      },
      {
        title: "Trading",
        pages: [
          reference(
            "ZK_INTENTS",
            "ZK Intents",
            "protocol/ZK_INTENTS.md",
            "intents",
          ),
          reference("RFQ", "Private RFQ", "protocol/RFQ.md", "rfq"),
        ],
      },
      {
        title: "Security",
        pages: [
          reference(
            "SECURITY_MODEL",
            "Security Model",
            "security/SECURITY.md",
            "security-model",
            [
              reference(
                "CRYPTOGRAPHY",
                "Cryptographic Assumptions",
                "protocol/CRYPTOGRAPHY.md",
                "cryptography",
              ),
              reference(
                "SEALPOOL_SPEC",
                "SealPool Specification",
                "hash-based/SPEC.md",
                "sealpool-specification",
              ),
              reference(
                "PROOF_SOUNDNESS",
                "Proof Soundness",
                "hash-based/SOUNDNESS.md",
                "proof-soundness",
              ),
              reference(
                "PROOF_PRIVACY",
                "Zero Knowledge",
                "hash-based/ZK.md",
                "zero-knowledge",
              ),
            ],
          ),
        ],
      },
      {
        title: "Reference",
        pages: [
          reference(
            "DEPLOYMENTS",
            "Deployments",
            "protocol/DEPLOYMENTS.md",
            "deployments",
          ),
          reference(
            "BENCHMARKS",
            "Gas & Transaction Costs",
            "operations/COSTS.md",
            "benchmarks",
          ),
        ],
      },
    ],
  },
  {
    id: "operate",
    title: "Operate",
    groups: [
      {
        title: "Relayers",
        pages: [
          reference(
            "RELAYER",
            "Intent Service",
            "operations/RELAYER.md",
            "relayers",
          ),
          reference(
            "SIMPLE_RELAYER",
            "Run a Relayer",
            "operations/SIMPLE_RELAYER.md",
            "relayer-operations",
          ),
          reference(
            "MIRRORS",
            "Tor & IPFS Mirrors",
            "operations/MIRRORS.md",
            "mirrors",
          ),
        ],
      },
      {
        title: "Makers",
        pages: [page("MAKER", "Run a Maker", "guides/MAKER.md", "/maker/")],
      },
      {
        title: "Releases",
        pages: [
          reference(
            "MAINNET_RELEASE",
            "Ethereum Mainnet Deployment",
            "operations/MAINNET_RELEASE.md",
            "mainnet-release",
          ),
          reference(
            "SEPOLIA_SANDBOX",
            "Sepolia Operations",
            "operations/SEPOLIA_SANDBOX.md",
            "sepolia-operations",
          ),
        ],
      },
    ],
  },
];

// Every page in reading order: each tab's groups in turn, with a page's children after it.
export const pages = tabs.flatMap((tab) =>
  tab.groups.flatMap((group) =>
    group.pages.flatMap(({ children, ...parent }) => [
      ...(parent.file
        ? []
        : [{ ...parent, tab: tab.id, group: group.title, parent: undefined }]),
      ...children
        .filter((child) => !child.file)
        .map(({ id, label, source, path }) => ({
          id,
          label,
          source,
          path,
          tab: tab.id,
          group: group.title,
          parent: parent.id,
        })),
    ]),
  ),
);
// Operator documents kept in the repository but not published. A docs link to one shows its
// repository path instead of a link.
export const unpublished = new Set([
  "operations/INCIDENTS.md",
  "operations/MAINNET_REHEARSALS.md",
  "operations/MULTISIGS.md",
]);
export const tabById = new Map(tabs.map((tab) => [tab.id, tab]));
export const pageById = new Map(pages.map((page) => [page.id, page]));
export const pageBySource = new Map(pages.map((page) => [page.source, page]));
export const pagePath = (id) => pageById.get(id)?.path;
const normalize = (path) => (path.endsWith("/") ? path : `${path}/`);
export const pageForPath = (pathname) =>
  pages.find(({ path }) => path === normalize(pathname));
// A tab's link in the top bar leads to its first page.
export const tabPath = (id) => pages.find((page) => page.tab === id)?.path;

// The web app links to `/?page=SWAP` and `/?page=AUDIT` (apps/web/src). A page ID in the query
// resolves to that page; AUDIT names the security model.
const queryIds = new Map([["AUDIT", "SECURITY_MODEL"]]);
export const queryPagePath = (id) => pagePath(queryIds.get(id) || id);
