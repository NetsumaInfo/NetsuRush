import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { nr, type Clip, type IndexedInfo } from "@/lib/bridge";
import { useApp } from "@/store";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { DetectionModelSelect } from "@/components/rushes/DetectionControls";
import { DetectionAdvancedSettings } from "@/components/rushes/DetectionAdvancedSettings";
import { cn } from "@/lib/utils";
import { scopedMedia, useScopeKey, PickRow, PickHeader, PickLoading, ConcurrencyControl } from "@/components/search/RushPickList";
import { SearchPerfMenu } from "@/components/search/SearchPerfMenu";
import { FRAME_CHOICES, framesOfMode, framesSatisfied, type SamplingFrames } from "@/lib/sampling";

type Props = {
  open: boolean;
  onClose: () => void;
  onIndex: (paths: string[], force: boolean, frames: SamplingFrames) => void;
};

type ClipState = "new" | "partial" | "failed" | "stale" | "detail" | "unknown" | "done";

// L'ordre des tests compte : un rush interrompu, périmé ou en échec passe AVANT le détail, sinon un
// index à refaire s'afficherait comme un simple écart de finesse.
function clipState(info: IndexedInfo | undefined, frames: SamplingFrames): ClipState {
  if (!info) return "new";
  if (!info.complete) return "partial";   // interrompu (app fermée avant la fin) → à re-traiter
  if (info.failed > 0) return "failed";   // traité mais N plans échoués → réessai MANUEL (pas auto)
  if (info.stale) return "stale";
  if (info.legacy) return "unknown";      // index antérieur au marqueur : son détail est indéchiffrable
  // Le détail demandé est la référence : en dessous, l'index existe mais ne répond pas à la demande.
  return framesSatisfied(info.mode, frames) ? "done" : "detail";
}

// Pré-cochés à l'ouverture comme sous le bouton « À faire » — une seule définition, sinon les deux
// dérivent. En sont exclus les états dont on ne peut pas déduire qu'un nouveau passage apporterait
// quelque chose : un rush qui a déjà résisté (échec) rejouerait le même mur à chaque ouverture, et
// un index au détail indéchiffrable est peut-être déjà au niveau demandé.
const NEEDS_INDEX: ClipState[] = ["new", "partial", "stale", "detail"];

// Sélecteur de rush à indexer : rushs de la portée (projet courant par défaut), confrontés au détail
// demandé ; ce qui n'y répond pas encore est pré-coché.
export function IndexPicker({ open, onClose, onIndex }: Props) {
  const { t } = useTranslation(["search", "common", "derush"]);
  const { loadClips, searchCutModel, setSearchCutModel, frames, setFrames } = useApp(
    useShallow((s) => ({
      loadClips: s.loadClips,
      searchCutModel: s.searchCutModel,
      setSearchCutModel: s.setSearchCutModel,
      frames: s.searchFrames,
      setFrames: s.setSearchFrames,
    })),
  );
  const scopeKey = useScopeKey();
  const [clips, setClips] = useState<Clip[] | null>(null);       // null = not loaded yet
  const [pick, setPick] = useState<Set<string>>(new Set());      // sélection du picker
  const [idxMap, setIdxMap] = useState<Record<string, IndexedInfo>>({});  // état d'indexation par chemin

  useEffect(() => {
    if (!open) { setClips(null); return; }
    let cancelled = false;
    // The user opens this to index: load the search model now, while they pick. A cold first rush
    // otherwise waited for Python, torch and SigLIP (about 8 s measured) only after the click. Not
    // during an indexing run: the request would then go to the CPU daemon and load a second copy.
    if (!useApp.getState().indexBusy) void nr.warmSearchIndex().catch(() => {});
    (async () => {
      if (useApp.getState().clips.length === 0) await loadClips();
      const media = scopedMedia();
      const r = await nr.searchIndexed();
      if (cancelled) return;
      setIdxMap(r.indexed || {});
      // Détail lu au store et non aux props du rendu : en dépendre relancerait ce chargement à
      // chaque changement de détail, et la sélection en cours serait écrasée sous les doigts.
      setPick(new Set(media.flatMap((c) =>
        NEEDS_INDEX.includes(clipState((r.indexed || {})[c.path], useApp.getState().searchFrames)) ? [c.path] : [])));
      setClips(media);
    })();
    return () => { cancelled = true; };
  }, [open, loadClips, scopeKey]);

  if (!open) return null;
  if (!clips) return <PickLoading title={t("indexPicker.title")} />;

  const todo = (c: Clip) => NEEDS_INDEX.includes(clipState(idxMap[c.path], frames));

  const confirmIndex = (force = false) => {
    const paths = [...pick];
    onClose();
    if (paths.length) onIndex(paths, force, frames);
  };
  const nTodo = clips.filter(todo).length;

  return (
    <Card className="block overflow-hidden p-0">
      <PickHeader
        title={t("indexPicker.title")} nTodo={nTodo}
        onTodo={() => setPick(new Set(clips.flatMap((c) => todo(c) ? [c.path] : [])))}
        onAll={() => setPick(new Set(clips.map((c) => c.path)))}
        onNone={() => setPick(new Set())}
      />
      {clips.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">{t("indexPicker.empty")}</div>
      ) : (
        <div className="max-h-80 overflow-auto p-1.5">
          {clips.map((c) => {
            const info = idxMap[c.path];
            const st = clipState(info, frames);
            const fc = info?.failed ?? 0;
            // One word per state, coloured only when something needs the user.
            const tag = st === "done" ? { t: t("indexPicker.status.done"), cls: "text-muted-foreground" }
              : st === "detail" ? { t: t("indexPicker.status.detail", { n: framesOfMode(info?.mode) }), cls: "text-primary" }
              : st === "unknown" ? { t: t("indexPicker.status.detailUnknown"), cls: "text-muted-foreground" }
              : st === "failed" ? { t: t("indexPicker.status.failed", { count: fc }), cls: "text-[var(--color-warn)]" }
              : st === "partial" ? { t: t("indexPicker.status.partial"), cls: "text-[var(--color-warn)]" }
              : st === "stale" ? { t: t("indexPicker.status.stale"), cls: "text-[var(--color-warn)]" }
              : { t: t("indexPicker.status.none"), cls: "text-muted-foreground" };
            return (
              <PickRow
                key={c.path} clip={c} checked={pick.has(c.path)} dim={st === "done"}
                onToggle={() => setPick((s) => { const n = new Set(s); n.has(c.path) ? n.delete(c.path) : n.add(c.path); return n; })}
                status={<span className={cn("w-28 shrink-0 text-right text-[11px]", tag.cls)}>{tag.t}</span>}
              />
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-3 py-2">
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-muted-foreground">{t("derush:shared.cutModel")}</span>
          <DetectionModelSelect model={searchCutModel} onChange={setSearchCutModel} className="w-36" withKeyframes />
          <DetectionAdvancedSettings model={searchCutModel} compact />
        </div>
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex items-center gap-1.5" />}>
            <span className="text-[11px] text-muted-foreground">{t("indexPicker.detail")}</span>
            <ToggleGroup value={[String(frames)]} spacing={0} variant="outline" size="sm"
              onValueChange={(v) => { const picked = Number(v[0]); if (picked) setFrames(picked as SamplingFrames); }}>
              {FRAME_CHOICES.map((count) => (
                <ToggleGroupItem key={count} value={String(count)} className="px-2.5 text-xs text-muted-foreground aria-pressed:bg-foreground/10 aria-pressed:text-foreground aria-pressed:font-medium aria-pressed:hover:bg-foreground/10">{count}</ToggleGroupItem>
              ))}
            </ToggleGroup>
          </TooltipTrigger>
          <TooltipContent className="max-w-64">{t("indexPicker.detailHint")}</TooltipContent>
        </Tooltip>
        <ConcurrencyControl />
        <SearchPerfMenu />
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={onClose}>{t("common:action.cancel")}</Button>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="sm" disabled={pick.size === 0} onClick={() => confirmIndex(true)} />}>
              {t("indexPicker.reindex")}
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{t("indexPicker.reindexHint")}</TooltipContent>
          </Tooltip>
          <Button size="sm" disabled={pick.size === 0} onClick={() => confirmIndex(false)}>
            {t("indexPicker.indexCount", { count: pick.size })}
          </Button>
        </div>
      </div>
    </Card>
  );
}
