import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { nr, type Clip } from "@/lib/bridge";
import { useApp } from "@/store";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { scopedMedia, useScopeKey, PickRow, PickHeader, PickLoading, ConcurrencyControl } from "@/components/search/RushPickList";

type FaceInfo = { faces: number; mtime: number };
type Props = {
  open: boolean;
  onClose: () => void;
  onIndex: (paths: string[], force: boolean) => void;
};

// Sélecteur de rush pour l'indexation des VISAGES — même système que l'IndexPicker de la recherche,
// simplifié (pas de mode rapide/précis : les visages échantillonnent 1 frame par plan). Marque les
// clips déjà indexés (visages) vs à faire ; auto-sélectionne ce qui manque.
export function FaceIndexPicker({ open, onClose, onIndex }: Props) {
  const { t } = useTranslation(["search", "common"]);
  const loadClips = useApp((s) => s.loadClips);
  const scopeKey = useScopeKey();
  const [clips, setClips] = useState<Clip[] | null>(null);
  const [pick, setPick] = useState<Set<string>>(new Set());
  const [faceMap, setFaceMap] = useState<Record<string, FaceInfo>>({});

  useEffect(() => {
    if (!open) { setClips(null); return; }
    let cancelled = false;
    (async () => {
      if (useApp.getState().clips.length === 0) await loadClips();
      const media = scopedMedia();
      const r = await nr.faceIndexed();
      if (cancelled) return;
      setFaceMap(r.indexed || {});
      // auto-sélection : les clips SANS visages indexés (les autres restent décochés).
      setPick(new Set(media.flatMap((c) => (r.indexed || {})[c.path] ? [] : [c.path])));
      setClips(media);
    })();
    return () => { cancelled = true; };
  }, [open, loadClips, scopeKey]);

  if (!open) return null;
  if (!clips) return <PickLoading title={t("faceIndexPicker.title")} />;

  const done = (c: Clip) => !!faceMap[c.path];
  const nTodo = clips.filter((c) => !done(c)).length;
  const confirm = (force = false) => {
    const paths = [...pick];
    onClose();
    if (paths.length) onIndex(paths, force);
  };

  return (
    <Card className="block overflow-hidden p-0">
      <PickHeader
        title={t("faceIndexPicker.title")} nTodo={nTodo}
        onTodo={() => setPick(new Set(clips.flatMap((c) => done(c) ? [] : [c.path])))}
        onAll={() => setPick(new Set(clips.map((c) => c.path)))}
        onNone={() => setPick(new Set())}
      />
      {clips.length === 0 ? (
        <div className="p-6 text-center text-xs text-muted-foreground">{t("faceIndexPicker.empty")}</div>
      ) : (
        <div className="max-h-80 overflow-auto p-1.5">
          {clips.map((c) => {
            const info = faceMap[c.path];
            return (
              <PickRow
                key={c.path} clip={c} checked={pick.has(c.path)} dim={!!info}
                onToggle={() => setPick((s) => { const n = new Set(s); n.has(c.path) ? n.delete(c.path) : n.add(c.path); return n; })}
                status={<span className="w-28 shrink-0 text-right text-[11px] text-muted-foreground">
                  {info ? t("faceIndexPicker.facesShort", { count: info.faces }) : t("faceIndexPicker.notIndexed")}
                </span>}
              />
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border px-3 py-2">
        <ConcurrencyControl />
        <div className="ml-auto flex items-center gap-1.5">
          <Button variant="ghost" size="sm" onClick={onClose}>{t("common:action.cancel")}</Button>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="sm" disabled={pick.size === 0} onClick={() => confirm(true)} />}>
              {t("faceIndexPicker.reindex")}
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{t("faceIndexPicker.reindexHint")}</TooltipContent>
          </Tooltip>
          <Button size="sm" disabled={pick.size === 0} onClick={() => confirm(false)}>
            {t("faceIndexPicker.indexCount", { count: pick.size })}
          </Button>
        </div>
      </div>
    </Card>
  );
}
