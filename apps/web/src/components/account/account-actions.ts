import { datedDownloadName, downloadText } from "../../files";
import { exportAccountFile } from "../../private-account";
import { recordBackup } from "../../account-backup-status";
import { errorText } from "../../errors";
import type { Session } from "../../types";
import { en } from "../../../../shared/i18n/core";

/** One click: the file is encrypted under the account password already. */
export async function downloadAccountFile(session: Session) {
  const { text, exportedAt, digest } = await exportAccountFile(session);
  await downloadText(
    datedDownloadName("account", session.name, exportedAt, "json"),
    text,
  );
  recordBackup(session, exportedAt, "file", digest);
}

export async function readChosenFile(file: File | undefined) {
  if (!file) throw new Error("Choose your account file.");
  if (file.size > 8_000_000) throw new Error("This file is too large.");
  return file.text();
}

/** A recovery file's bytes: a PDF, a page or text, told apart by what it holds, not its name. */
export async function readRecoveryBytes(file: File | undefined) {
  if (!file) throw new Error("Choose your recovery file.");
  if (file.size > 16_000_000) throw new Error("This file is too large.");
  return new Uint8Array(await file.arrayBuffer());
}

/** Account errors are shown as written; anything unexpected gets the app's wording. */
export const accountError = (failure: unknown) =>
  failure instanceof Error && failure.name === "NotAllowedError"
    ? en("The browser didn’t allow that request, or it was cancelled.")
    : failure instanceof Error && failure.name !== "OperationError"
      ? failure.message
      : errorText(failure);
