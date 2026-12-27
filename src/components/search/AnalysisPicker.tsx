import { useEffect, useRef, useState } from "react";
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

export type AnalysisKind = "shots" | "faces";
export type AnalysisKinds = { shots: boolean; faces: boolean };

type Props = {
  kinds: AnalysisKinds | null;   // null = closed
  onKinds: (k: AnalysisKinds) => void;
  onClose: () => void;
  onRun: (paths: string[], kinds: AnalysisKinds, force: boolean, frames: SamplingFrames) => void;
};

type ShotState = "new" | "partial" | "failed" | "stale" | "detail" | "unknown" | "done";
type FaceInfo = { faces: number; mtime: number };

// L'ordre des tests compte : un rush interrompu, périmé ou en échec passe AVANT le détail, sinon un
// index à refaire s'afficherait comme un simple écart de finesse.
function shotState(info: IndexedInfo | undefined, frames: SamplingFrames): ShotState {
  if (!info) return "new";
  if (!info.complete) return "partial";   // interrompu (app fermée avant la fin) → à re-traiter
  if (info.failed > 0) return "failed";   // traité mais N plans échoués → réessai MANUEL (pas auto)
  if (info.stale) return "stale";
  if (info.legacy) return "unknown";      // index antérieur au marqueur : son détail est indéchiffrable
  // Le détail demandé est la référence : en dessous, l'index existe mais ne répond pas à la demande.
  return framesSatisfied(info.mode, frames) ? "done" : "detail";
}

// Pré-cochés comme sous le bouton « À faire » — une seule définition, sinon les deux dérivent. En sont
// exclus les états dont on ne peut pas déduire qu'un nouveau passage apporterait quelque chose : un
// rush qui a déjà résisté (échec) rejouerait le même mur, et un index au détail indéchiffrable est
// peut-être déjà au niveau demandé.
const SHOTS_TODO: ShotState[] = ["new", "partial", "stale", "detail"];

// One picker for both passes. The rush list and its ticks are shared, so going from shots to faces
// keeps the rushes already chosen; with both on, the faces run after the shots on the same cut.
export function AnalysisPicker({ kinds, onKinds, onClose, onRun }: Props) {
  const { t } = useTranslation(["search", "common", "derush"]);
  const open = kinds !== null;
  const { loadClips, searchCutModel, setSearchCutModel, frames, setFrames, shotsBusy, facesBusy } = useApp(
    useShallow((s) => ({
      loadClips: s.loadClips,
      searchCutModel: s.searchCutModel,
      setSearchCutModel: s.setSearchCutModel,
      frames: s.searchFrames,
      setFrames: s.setSearchFrames,
      shotsBusy: !!s.indexBusy || s.facesQueued > 0,
      facesBusy: !!s.faceBusy || s.facesQueued > 0,
    })),
  );
  const scopeKey = useScopeKey();
  const [clips, setClips] = useState<Clip[] | null>(null);       // null = not loaded yet
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [shotMap, setShotMap] = useState<Record<string, IndexedInfo>>({});
  const [faceMap, setFaceMap] = useState<Record<string, FaceInfo>>({});
  // Ticks the user changed by hand survive a change of passes; untouched ones follow « À faire ».
  const touched = useRef(false);

  const wantShots = !!kinds?.shots;
  const wantFaces = !!kinds?.faces;

  useEffect(() => {
    if (!open) { setClips(null); touched.current = false; return; }
    let cancelled = false;
    (async () => {
      if (useApp.getState().clips.length === 0) await loadClips();
      const media = scopedMedia();
      const [shots, faces] = await Promise.all([
        nr.searchIndexed().catch(() => ({ indexed: {} as Record<string, IndexedInfo> })),
        nr.faceIndexed().catch(() => ({ indexed: {} as Record<string, FaceInfo> })),
      ]);
      if (cancelled) return;
      setShotMap(shots.indexed || {});
      setFaceMap(faces.indexed || {});
      setClips(media);
    })();
    return () => { cancelled = true; };
  }, [open, loadClips, scopeKey]);

  // Load what the run will need while the user picks: SigLIP for shots (about 8 s cold), the face
  // engines for faces (10 to 70 s of imports). Not during a run, which already holds a daemon.
  useEffect(() => {
    if (!open) return;
    const st = useApp.getState();
    if (st.indexBusy || st.faceBusy) return;
    if (wantShots) void nr.warmSearchIndex().catch(() => {});
    if (wantFaces) void nr.warmFaceEngines().catch(() => {});
  }, [open, wantShots, wantFaces]);

  const shotTodo = (c: Clip) => SHOTS_TODO.includes(shotState(shotMap[c.path], frames));
  const faceTodo = (c: Clip) => !faceMap[c.path];
  const todo = (c: Clip) => (wantShots && shotTodo(c)) || (wantFaces && faceTodo(c));

  // Pre-tick what the chosen passes still need, until the user ticks by hand.
  useEffect(() => {
    if (!clips || touched.current) return;
    setPick(new Set(clips.flatMap((c) => todo(c) ? [c.path] : [])));
  }, [clips, wantShots, wantFaces, frames, shotMap, faceMap]);

  if (!kinds) return null;
  const title = t("analysisPicker.title");
  if (!clips) return <PickLoading title={title} />;

  const setByHand = (next: Set<string>) => { touched.current = true; setPick(next); };
  const nTodo = clips.filter(todo).length;
  const both = wantShots && wantFaces;
  const run = (force: boolean) => {
    const paths = clips.flatMap((c) => pick.has(c.path) ? [c.path] : []);
    onClose();
    if (paths.length) onRun(paths, kinds, force, frames);
  };

  const shotTag = (c: Clip) => {
    const info = shotMap[c.path];
    const st = shotState(info, frames);
    // One word per state, coloured only when something needs the user.
    return st === "done" ? { t: t("indexPicker.status.done"), cls: "text-muted-foreground" }
      : st === "detail" ? { t: t("indexPicker.status.detail", { n: framesOfMode(info?.mode) }), cls: "text-primary" }
      : st === "unknown" ? { t: t("indexPicker.status.detailUnknown"), cls: "text-muted-foreground" }
      : st === "failed" ? { t: t("indexPicker.status.failed", { count: info?.failed ?? 0 }), cls: "text-[var(--color-warn)]" }
      : st === "partial" ? { t: t("indexPicker.status.partial"), cls: "text-[var(--color-warn)]" }
      : st === "stale" ? { t: t("indexPicker.status.stale"), cls: "text-[var(--color-warn)]" }
      : { t: t("indexPicker.status.none"), cls: "text-muted-foreground" };
  };
  const faceTag = (c: Clip) => {
    const info = faceMap[c.path];
    return info ? t("faceIndexPicker.facesShort", { count: info.faces }) : t("faceIndexPicker.notIndexed");
  };

  const kindValue = [wantShots && "shots", wantFaces && "faces"].filter(Boolean) as string[];
  const runLabel = both ? t("analysisPicker.runBoth", { count: pick.size })
    : wantFaces ? t("faceIndexPicker.indexCount", { count: pick.size })
      : t("indexPicker.indexCount", { count: pick.size });
  const reindexHint = both ? t("analysisPicker.reindexBothHint")
    : wantFaces ? t("faceIndexPicker.reindexHint") : t("indexPicker.reindexHint");
  const blocked = (wantShots && shotsBusy) || (wantFaces && facesBusy);

  return (
    <Card className="block overflow-hidden p-0">
      <PickHeader
        title={title} nTodo={nTodo}
        onTodo={() => setByHand(new Set(clips.flatMap((c) => todo(c) ? [c.path] : [])))}
        onAll={() => setByHand(new Set(clips.map((c) => c.path)))}
        onNone={() => setByHand(new Set())}
      />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-3 py-2">
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex items-center gap-1.5" />}>
            <span className="text-[11px] text-muted-foreground">{t("analysisPicker.kinds")}</span>
            <ToggleGroup multiple value={kindValue} spacing={0} variant="outline" size="sm"
              onValueChange={(v) => {
                const next = { shots: v.includes("shots"), faces: v.includes("faces") };
                if (next.shots || next.faces) onKinds(next);   // at least one pass stays on
              }}>
              {(["shots", "faces"] as const).map((k) => (
                <ToggleGroupItem key={k} value={k}
                  className="px-2.5 text-xs text-muted-foreground aria-pressed:bg-foreground/10 aria-pressed:text-foreground aria-pressed:font-medium aria-pressed:hover:bg-foreground/10">
                  {k === "shots" ? t("analysisPicker.kindShots") : t("analysisPicker.kindFaces")}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">{t("analysisPicker.kindsHint")}</TooltipContent>
        </Tooltip>
        {blocked && (
          <span role="status" className="text-[11px] text-[var(--color-warn)]">{t("analysisPicker.busy")}</span>
        )}
      </div>
      {clips.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">{t("indexPicker.empty")}</div>
      ) : (
        <div className="max-h-80 overflow-auto p-1.5">
          {both && (
            <div aria-hidden className="flex items-center gap-2.5 px-2.5 pb-1 text-[11px] text-muted-foreground">
              <span className="flex-1" />
              <span className="w-24 shrink-0 text-right">{t("analysisPicker.kindShots")}</span>
              <span className="w-24 shrink-0 text-right">{t("analysisPicker.kindFaces")}</span>
            </div>
          )}
          {clips.map((c) => {
            const shot = wantShots ? shotTag(c) : null;
            return (
              <PickRow
                key={c.path} clip={c} checked={pick.has(c.path)} dim={!todo(c)}
                onToggle={() => { const n = new Set(pick); n.has(c.path) ? n.delete(c.path) : n.add(c.path); setByHand(n); }}
                status={<>
                  {shot && <span className={cn("shrink-0 text-right text-[11px]", both ? "w-24" : "w-28", shot.cls)}>{shot.t}</span>}
                  {wantFaces && <span className={cn("shrink-0 text-right text-[11px] text-muted-foreground", both ? "w-24" : "w-28")}>{faceTag(c)}</span>}
                </>}
              />
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-3 py-2">
        {wantShots && (
          <>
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
          </>
        )}
        <ConcurrencyControl />
        {wantShots && <SearchPerfMenu />}
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={onClose}>{t("common:action.cancel")}</Button>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="sm" disabled={pick.size === 0 || blocked} onClick={() => run(true)} />}>
              {t("indexPicker.reindex")}
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{reindexHint}</TooltipContent>
          </Tooltip>
          <Button size="sm" disabled={pick.size === 0 || blocked} onClick={() => run(false)}>
            {runLabel}
          </Button>
        </div>
      </div>
    </Card>
  );
}
