import { en, say, t } from "../../../shared/i18n/core";
import { statementScreening } from "../deposit-screening";
import "./statements.css";

/** What an AML report is, in one paragraph on /verify. */
export function AmlLede() {
  return (
    <p className="aml-lede">
      {t(
        "Balances in SEAL are private. If a bank, an exchange or an accountant asks where your funds came from, you can show them a statement of your own account, proved with its key: an AML report. Anyone can check it on this page.",
      )}
    </p>
  );
}

const screeningDetails = {
  topic: en("Screening"),
  lead: en("It screens each funding address."),
  details: en(
    "Each deposit’s funding address is checked against the deposit screening list this app uses (eth-labels: sanctioned, exploit and phishing addresses). The report records the answer; the verifier checks again with the list it has now.",
  ),
};

const reportDetails: { topic: string; lead: string; details: string }[] = [
  {
    topic: en("Completely optional"),
    lead: en("It’s optional."),
    details: en(
      "SEAL never requires an AML report to use the SEAL protocol. By design, the protocol is decentralized: once deployed, its smart contracts are a permanent part of Ethereum’s state, and nobody can change them or shut them off. This app is only a way to interact with those permissionless, immutable contracts. Make a report if a regulator, a bank, or anyone else asks where your funds came from.",
    ),
  },
  {
    topic: en("Proves account activity"),
    lead: en("It shows your account activity."),
    details: en(
      "Cover your full history or a date range. The report shows deposits and the addresses that funded them, withdrawals and their recipients, payments, swaps and balances.",
    ),
  },
  {
    topic: en("Private payments"),
    lead: en("Private payments keep the other party private."),
    details: en(
      "The report can show private payments you sent or received. By design, it keeps the other party’s name and address private.",
    ),
  },
  ...(statementScreening ? [screeningDetails] : []),
  {
    topic: en("Your data stays private"),
    lead: en("Your device creates the report."),
    details: en(
      "Your account keys protect your private data. SEAL cannot read it. Your device builds the report and its proofs locally.",
    ),
  },
  {
    topic: en("What sharing reveals"),
    lead: en("Sharing links the listed transactions to you."),
    details: en(
      "Assume the recipient may publish the report. Anyone with a copy can see the activity and balances you included, link the listed transactions to you, and see when a listed note still unspent is spent later.",
    ),
  },
  {
    topic: en("Spending access"),
    lead: en("Your spending keys stay private."),
    details: en("The report contains no spending keys. Recipients cannot use it to spend your assets."),
  },
  {
    topic: en("Verifiable report"),
    lead: en("Anyone can verify it."),
    details: en(
      "The verifier checks the report’s key proofs, which only your account’s key can make, and reads every entry and balance again from the blockchain. Editing anything in the file makes the check fail.",
    ),
  },
];

export function AmlPoints() {
  return (
    <ul className="aml-points">
      {reportDetails.map(({ topic, lead, details }) => (
        <li key={topic}>
          <strong>{say(lead)}</strong> {say(details)}
        </li>
      ))}
    </ul>
  );
}

export function AmlReportTable({ headingId }: { headingId: string }) {
  return (
    <div className="aml-report-table">
      <table aria-labelledby={headingId}>
        <thead>
          <tr>
            <th scope="col">{t("Topic")}</th>
            <th scope="col">{t("Details")}</th>
          </tr>
        </thead>
        <tbody>
          {reportDetails.map(({ topic, details }, index) => (
            <tr key={topic}>
              <th scope="row">
                <span className="aml-topic">
                  <span className="aml-topic-number">{index + 1}.</span> <span>{say(topic)}</span>
                </span>
              </th>
              <td>{say(details)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
