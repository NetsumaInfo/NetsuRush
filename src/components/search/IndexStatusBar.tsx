import { NetsuIcon } from "@/components/ui/netsu-icon";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Spinner } from "@/components/ui/spinner";
import { cn, uiLocale } from "@/lib/utils";

type Props = {
  loading?: boolean;
  warming?: boolean;
  indexed: number;
  frames: number;
  indexing: boolean;              // indexation des plans en cours
  facing?: boolean;               // indexation des visages en cours (indépendante)
  pickerOpen?: boolean;           // le sélecteur de plans est ouvert (bouton actif)
  faceIdxPickerOpen?: boolean;    // le sélecteur de visages est ouvert (bouton actif)
  onOpenPicker: () => void;
  onIndexFaces: () => void;
};

// Ligne d'état de l'index : ce que la portée contient, puis les deux entrées d'indexation.
// Volontairement NON collante — c'est du contexte, pas un outil de navigation.
export function IndexStatusBar({
  loading = false, warming = false, indexed, frames, indexing, facing = false,
  pickerOpen = false, faceIdxPickerOpen = false, onOpenPicker, onIndexFaces,
}: Props) {
  const { t } = useTranslation("search");
  const fmt = new Intl.NumberFormat(uiLocale());
  const action = "text-muted-foreground hover:text-foreground";
  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      {loading ? (
        <span className="inline-flex items-center gap-2"><Spinner className="size-3.5" /> {t("indexStatusBar.loadingData")}</span>
      ) : warming ? (
        <span className="inline-flex items-center gap-1.5"><Spinner className="size-3" /> {t("indexProgress.readyingSearch")}</span>
      ) : (
        <span className="tabular-nums">
          {t("indexStatusBar.summary", { rushes: fmt.format(indexed), shots: fmt.format(frames), count: frames })}
        </span>
      )}

      <div className="flex-1" />

      {/* Infobulles vers le BAS : au-dessus, elles s'ouvriraient par-dessus la barre collante. */}
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="sm" onClick={onOpenPicker} disabled={indexing}
          className={cn(action, pickerOpen && "bg-accent text-foreground")} />}>
          <NetsuIcon name="search-index" busy={indexing} className="size-3.5" />
          {indexing ? t("indexStatusBar.indexingPlans") : t("indexStatusBar.index")}
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64">{t("indexStatusBar.indexTooltip")}</TooltipContent>
      </Tooltip>
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="sm" onClick={onIndexFaces} disabled={facing}
          className={cn(action, faceIdxPickerOpen && "bg-accent text-foreground")} />}>
          <NetsuIcon name="search-face" busy={facing} className="size-3.5" />
          {facing ? t("indexStatusBar.indexingFaces") : t("indexStatusBar.faces")}
        </TooltipTrigger>
        <TooltipContent side="bottom" className="max-w-64">{t("indexStatusBar.indexFacesTooltip")}</TooltipContent>
      </Tooltip>
    </div>
  );
}
