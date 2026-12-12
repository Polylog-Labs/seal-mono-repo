import { saveVault } from "../../src/storage";
import type { Config } from "../../src/types";
import { accountAccessFixture } from "./account-access";
import { fixtureNotes } from "./native-notes";

export async function notesAccountFixture(
  config: Config,
  holdings: { position: string; shares: string }[],
) {
  const account = await accountAccessFixture(config);
  await account.enroll();
  try {
    const session = account.session()!;
    const state = await fixtureNotes(config, session, holdings);
    await saveVault(session);
    return { commitments: state.notes.map((note) => note.cm) };
  } finally {
    account.close();
  }
}
