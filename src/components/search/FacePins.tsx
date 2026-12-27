import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { useApp } from "@/store";

// Faces picked in the Faces hub, under the bar. The search shows their shots; words typed in the
// bar then rank those shots ("qui court", "de nuit"). Removing the last chip goes back to a plain
// search.
export function FacePins() {
  const { t } = useTranslation("search");
  const { facePins, removeFacePin, posQuery, openFaceHub } = useApp(useShallow((s) => ({
    facePins: s.facePins, removeFacePin: s.removeFacePin, posQuery: s.posQuery, openFaceHub: s.openFaceHub,
  })));
  if (facePins.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1">
      <span className="text-[11px] text-muted-foreground">{t("facePins.label", { count: facePins.length })}</span>
      {facePins.map((p, i) => (
        <span key={`${p.file_path}#${p.scene_index}#${p.face_index}#${p.domain}`}
          className="inline-flex items-center gap-1 rounded-full border border-primary bg-primary/15 py-0.5 pl-0.5 pr-0.5 text-xs text-primary">
          <span className="size-6 shrink-0 overflow-hidden rounded-full bg-muted">
            {p.thumb
              ? <img src={p.thumb} alt={t("facePins.alt")} className="h-full w-full object-cover" />
              : <NetsuIcon name="face" className="m-1 size-4 text-muted-foreground" />}
          </span>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={t("facePins.remove")}
              onClick={() => removeFacePin(i)}
              className="size-5 rounded-full text-primary hover:bg-primary/20 hover:text-primary" />}>
              <NetsuIcon name="close" className="size-3" />
            </TooltipTrigger>
            <TooltipContent>{t("facePins.remove")}</TooltipContent>
          </Tooltip>
        </span>
      ))}
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="xs" onClick={() => openFaceHub("gallery", true)}
          className="text-muted-foreground hover:text-foreground" />}>
          <NetsuIcon name="user-plus" className="size-3.5" /> {t("facePins.add")}
        </TooltipTrigger>
        <TooltipContent className="max-w-64">{t("facePins.addTooltip")}</TooltipContent>
      </Tooltip>
      {!posQuery.trim() && <span className="text-[11px] text-muted-foreground">{t("facePins.hint")}</span>}
    </div>
  );
}
