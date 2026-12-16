import { Download, Share } from "lucide-react";
import { t } from "../../../shared/i18n/core";
import {
  browserPaymentShare,
  sharePaymentFile,
  type PaymentFileDownload,
} from "../payment-share";
import { appShell } from "../platform/shell";
import { useMacApp } from "../platform/use-mac-app";
import { FileExportButton } from "./FileExportButton";

export function PaymentFileButton({
  file,
  compact = false,
}: {
  file: PaymentFileDownload;
  compact?: boolean;
}) {
  const mac = useMacApp();
  const share = appShell ? !mac : !!browserPaymentShare(file);
  const Icon = share ? Share : Download;
  return (
    <FileExportButton
      file={file}
      onExport={sharePaymentFile}
      className={
        compact
          ? "button secondary small-button"
          : "button secondary full-width"
      }
    >
      <Icon size={16} aria-hidden="true" />{" "}
      {share
        ? t("Share payment file")
        : compact
          ? t("Download file")
          : t("Download payment file")}
    </FileExportButton>
  );
}
