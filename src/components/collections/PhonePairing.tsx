import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { convexConfigured } from "@/lib/convexEnv";
import { pairingPayload } from "@/lib/collab/collection/phonePairing";
import { useApp } from "@/store";
import { QrCode } from "./QrCode";
import { usePairingCode } from "./usePairingCode";
import { usePhonePairing } from "./usePhonePairing";

const QR_SIZE_CLASS = "size-48";

function PairingDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { t } = useTranslation(["collections", "common"]);
  const pairing = usePhonePairing(open);
  const pairingCode = usePairingCode(open);
  const loadCollections = useApp((s) => s.loadCollections);
  const loadCollectionFolders = useApp((s) => s.loadCollectionFolders);
  const ready = pairing.status === "waiting" || pairing.status === "paired";
  const showQr = ready && pairingCode.code !== null;

  // The folder and collection are created behind the dialog: show them in the grid once they exist.
  useEffect(() => {
    if (ready) { void loadCollections(); void loadCollectionFolders(); }
  }, [ready, loadCollections, loadCollectionFolders]);

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t("phone.title")}</DialogTitle>
          <DialogDescription>{t("phone.steps")}</DialogDescription>
        </DialogHeader>
        <div className="flex flex-col items-center gap-3">
          {!showQr && pairing.status !== "failed" && <div className={`${QR_SIZE_CLASS} flex items-center justify-center`}><Spinner className="size-5" /></div>}
          {showQr && <QrCode value={pairingPayload(pairing.projectId, pairingCode.code!)} label={t("phone.qrLabel")} className={`${QR_SIZE_CLASS} rounded-lg`} />}
          {pairingCode.failed && <p role="alert" className="text-center text-xs text-destructive">{t("phone.codeFailed")}</p>}
          {pairing.status === "failed" && <p role="alert" className="text-center text-xs text-destructive">{pairing.message}</p>}
          {pairing.status === "waiting" && <p className="flex items-center gap-2 text-xs text-muted-foreground"><Spinner className="size-3.5" />{t("phone.waiting")}</p>}
          {pairing.status === "paired" && <p role="status" className="flex items-center gap-2 text-sm font-medium text-primary"><Smartphone className="size-4" />{t("phone.paired")}</p>}
        </div>
        <DialogFooter><Button variant="outline" onClick={onClose}>{t("common:action.close")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Header action of the collections grid: opens the dialog that pairs a phone with this account. */
export function PhonePairingButton() {
  const { t } = useTranslation("collections");
  const [open, setOpen] = useState(false);
  if (!convexConfigured) return null;
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={<Button variant="outline" size="icon-sm" aria-label={t("phone.action")} onClick={() => setOpen(true)}
          className="text-muted-foreground hover:text-foreground" />}>
          <Smartphone className="size-4" />
        </TooltipTrigger>
        <TooltipContent>{t("phone.action")}</TooltipContent>
      </Tooltip>
      {open && <PairingDialog open={open} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Small marker on a collection the phone fills. */
export function PhoneBadge({ phone }: { phone?: { pairedAt: number } | null }) {
  const { t } = useTranslation("collections");
  if (!phone) return null;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex" aria-label={t("phone.badge")} />}>
        <Smartphone className="size-3 text-primary" />
      </TooltipTrigger>
      <TooltipContent>{t("phone.badge")}</TooltipContent>
    </Tooltip>
  );
}
