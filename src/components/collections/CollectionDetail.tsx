// Détail d'un dossier de collection : grille des plans gardés (machinerie média du derush — vignette +
// aperçu au survol). Les MODES D'AFFICHAGE vivent au niveau de la LISTE des collections (CollectionsView)
// ; ICI on garde le TRI + le FILTRE PAR TAGS (organiser les plans du dossier). Un inspecteur édite les
// méta du plan sélectionné (note, label, tags, annotation).
import { useEffect, useMemo, useRef, useState } from "react";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { nr, type Collection, type CollectionMeta, type CollectionShot, type CollectionShotPatch, type ExportClipInput } from "@/lib/bridge";
import { useApp } from "@/store";
import { hostConnected } from "@/store/hostStatus";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Toggle } from "@/components/ui/toggle";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { toast } from "@/components/ui/toast";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ExportButton } from "@/components/export/ExportButton";
import { ShotCard } from "@/components/rushes/ShotCard";
import { useShotGrid } from "@/components/rushes/useShotGrid";
import { usePanelResize } from "@/hooks/usePanelResize";
import { useTimelineTarget } from "@/components/rushes/useTimelineTarget";
import { TimelineTargetSelect } from "@/components/rushes/TimelineTargetSelect";
import { canFewerCols, canMoreCols, fmt, gridContainerStyle, nextSegId, stepCols } from "@/components/rushes/cutStudioShared";
import { type ScenePlayerApi } from "@/components/player/ScenePlayer";
import { CollectionGlyph } from "./collectionGlyph";
import { FolderEditor } from "./FolderEditor";
import { useSharedCollection } from "@/lib/collab/collection/useSharedCollection";
import { patchSharedShot } from "@/lib/collab/collection/session";
import { ShotInspector } from "./ShotInspector";
import { CollectionSidePanel } from "./CollectionSidePanel";
import { RangeSelectionProvider } from "./rangeSelection";
import { LoadError } from "./LoadError";
import { gridKeyHandler, nextSelection, type ToggleMods } from "./gridSelection";
import {
  collectTags, sortShots, filterShots, labelColor, labelNameKey, loadShotSort, saveShotSort,
  EMPTY_FILTER, SORT_KEYS, SORT_LABELS, type CollSortKey, type ShotFilter,
} from "./collectionShared";
import { collabErrorText } from "@/lib/collab/errors";
import { uiLocale } from "@/lib/utils";
import { errorText } from "@/lib/errorText";

// Sous cette largeur la vue passe en colonne (lecteur en tête, grille dessous) et la grille garde
// toujours MIN_GRID_W : mêmes seuils que le Découpage, qui vit dans les mêmes contenants étroits
// (panneau CEP ~560 px, fenêtre épinglée).
const NARROW_W = 640;
const MIN_GRID_W = 260;

// Per-collection cache (module scope): reopening a collection paints its last known content at once
// and revalidates in the background. Kept in step with every local edit by the effect below.
const COLLECTION_CACHE_MAX = 12;
const collectionCache = new Map<string, Collection>();
function cacheCollection(c: Collection) {
  collectionCache.delete(c.id);
  collectionCache.set(c.id, c);
  if (collectionCache.size > COLLECTION_CACHE_MAX) {
    const oldest = collectionCache.keys().next().value;
    if (oldest !== undefined) collectionCache.delete(oldest);
  }
}

export function CollectionDetail({ id }: { id: string }) {
  const { t: tr } = useTranslation(["collections", "common"]);
  const { closeCollection, connected, loadCollections, collectionTags, loadCollectionTags, archiveCollection } = useApp(
    useShallow((s) => ({ closeCollection: s.closeCollection, connected: hostConnected(s), loadCollections: s.loadCollections, collectionTags: s.collectionTags, loadCollectionTags: s.loadCollectionTags, archiveCollection: s.archiveCollection })),
  );
  const pinned = useApp((s) => s.pinned);
  const [localColl, setColl] = useState<Collection | null>(() => collectionCache.get(id) ?? null);
  useEffect(() => { if (localColl && localColl.id === id) cacheCollection(localColl); }, [localColl, id]);
  const shared = useSharedCollection(localColl);
  const coll = shared.collection ?? (localColl?.collaboration?.projectId ? { ...localColl, shots: [] } : localColl);
  const sharedProjectId = localColl?.collaboration?.projectId;
  const [loading, setLoading] = useState(() => !collectionCache.has(id));
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [editing, setEditing] = useState(false);
  const [editShare, setEditShare] = useState(false);
  const openEditor = (share: boolean) => { setEditShare(share); setEditing(true); };
  const role = localColl?.collaboration?.role ?? shared.access?.role;
  const roleKey = role === "owner" ? "share.owner" : role === "editor" ? "share.roleEditor" : "share.permView";
  // A viewer, or a share whose role is not known yet, must not look editable.
  const readOnly = !!sharedProjectId && role === "viewer";
  // Libellé publié AUSSI dans le store : la pastille d'export l'affiche (cf. ExportStatusToast).
  // L'état local reste pour éteindre les boutons pendant l'opération.
  const setExportBusy = useApp((s) => s.setExportBusy);
  const setExportProgress = useApp((s) => s.setExportProgress);
  const [busy, setBusyLocal] = useState<string | null>(null);
  const setBusy = (label: string | null) => {
    setBusyLocal(label);
    if (label) setExportProgress(0);
    setExportBusy(label);
  };
  // Seules les ERREURS restent affichées : elles décrivent un état à corriger. Les retours de
  // réussite passent par une pastille qui s'efface d'elle-même (cf. `toast`).
  const [error, setError] = useState<string | null>(null);
  // A failed load with nothing to show: the grid says so (and offers a retry) instead of "empty folder".
  const [loadError, setLoadError] = useState<string | null>(null);
  const [sidePanel, setSidePanel] = useState<boolean>(() => typeof localStorage !== "undefined" && localStorage.getItem("nr.coll.side") === "1");
  const toggleSide = (v: boolean) => { setSidePanel(v); try { localStorage.setItem("nr.coll.side", v ? "1" : "0"); } catch { /* noop */ } };
  const [archiving, setArchiving] = useState(false);
  // Plan OUVERT dans le lecteur de droite. Indépendant de la sélection, comme au Découpage :
  // un clic (dé)sélectionne, un double-clic ouvre — sinon on ne peut plus lire un plan sans
  // vider la sélection, ni garder une sélection en regardant un plan.
  const [openShot, setOpenShot] = useState<CollectionShot | null>(null);
  useEffect(() => {
    if (!sharedProjectId || !shared.collection) return;
    const available = new Map(shared.collection.shots.filter((shot) => shot.path).map((shot) => [shot.id, shot]));
    setSel((previous) => [...previous].every((key) => available.has(key)) ? previous : new Set([...previous].filter((key) => available.has(key))));
    setOpenShot((previous) => previous ? available.get(previous.id) ?? null : null);
  }, [sharedProjectId, shared.collection]);
  // Plans retirés (pile d'annulation) → Ctrl+Z les restaure (pas de confirmation bloquante : window.confirm
  // est interdit par Tauri). On garde l'objet complet (tags/label/note) → restauration fidèle.
  const [undoStack, setUndoStack] = useState<CollectionShot[]>([]);

  // Largeur du panneau lecteur et gestes de la poignée — MÊME implémentation que le Découpage
  // (glisser, molette, forcer sous le minimum pour fermer, rouvrir depuis le trait), clé dédiée.
  const { panelW, startPanelDrag, handleRef, onHandleKeyDown, edgeRef, startEdgeDrag } = usePanelResize({
    storageKey: "nr.coll.panelW", max: 600, open: sidePanel, setOpen: toggleSide,
  });

  // Largeur RÉELLE de la vue (≠ largeur de fenêtre) : le détail d'une collection vit aussi dans le
  // panneau CEP et la fenêtre épinglée. Sous NARROW_W on empile, sinon le lecteur latéral ne
  // laisserait plus qu'une bande à la grille (cf. CutStudio).
  const rootRef = useRef<HTMLDivElement>(null);
  const [rootW, setRootW] = useState(0);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRootW(el.clientWidth));
    setRootW(el.clientWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const narrow = rootW > 0 && rootW < NARROW_W;
  const asideW = rootW ? Math.min(panelW, Math.max(MIN_GRID_W, rootW - MIN_GRID_W)) : panelW;

  const [sort, setSortState] = useState<CollSortKey>(loadShotSort);
  const [filter, setFilter] = useState<ShotFilter>(EMPTY_FILTER);
  const setSort = (s: CollSortKey) => { setSortState(s); saveShotSort(s); };
  const toggleTag = (t: string) => setFilter((f) => ({ ...f, tags: f.tags.includes(t) ? f.tags.filter((x) => x !== t) : [...f.tags, t] }));

  const grid = useShotGrid({ narrow });
  const target = useTimelineTarget(connected);
  const playerApi = useRef<ScenePlayerApi | null>(null);

  // « Tout lire » concentre la lecture sur la grille : le lecteur latéral s'arrête pour libérer son
  // décodeur, comme au Découpage — deux sources de lecture concurrentes se disputaient le GPU.
  function setGridPlayback(enabled: boolean) {
    if (enabled) playerApi.current?.pause();
    grid.setGridPlay(enabled);
  }

  async function reload() {
    if (!collectionCache.has(id)) setLoading(true);   // cached: keep showing it, refresh silently
    setLoadError(null);
    try {
      const c = await nr.collections?.load(id);
      if (c) cacheCollection(c); else collectionCache.delete(id);
      setColl(c ?? null);
      // `out` FAIT PARTIE de l'instant de vignette (thumbTime borne l'avance à 40 % du plan) : sans
      // lui la préchauffe générait une image que la carte ne demanderait jamais, et chaque plan de
      // moins de 1,25 s repartait sur son propre RPC.
      if (c?.shots?.length && !c.collaboration?.projectId) grid.warmThumbs(c.shots.map((s) => ({ path: s.path, in: s.in, out: s.out, inFrame: s.inFrame, fps: s.fps })));
    } catch (e) {
      // Content already on screen stays (the footer carries the cause); with none, the grid shows the failure.
      if (collectionCache.has(id)) setError(errorText(e)); else setLoadError(errorText(e));
    } finally { setLoading(false); }
  }
  useEffect(() => { void reload(); void loadCollectionTags(); setColl(collectionCache.get(id) ?? null); setLoading(!collectionCache.has(id)); setSel(new Set()); anchorRef.current = null; setFilter(EMPTY_FILTER); /* eslint-disable-next-line */ }, [id]);
  useEffect(() => {
    const changed = (event: Event) => { if ((event as CustomEvent<{ id: string }>).detail.id === id) void reload(); };
    window.addEventListener("nr-collection-shared", changed);
    return () => window.removeEventListener("nr-collection-shared", changed);
  }, [id]);

  // Proxies déjà encodés résolus d'un coup : les cartes connaissent l'URL de leur aperçu avant
  // d'arriver à l'écran, donc le défilement n'émet plus un RPC par carte. Refait sur changement de
  // densité (le palier de hauteur entre dans la clé de cache).
  useEffect(() => {
    const shots = (coll?.shots ?? []).filter((shot) => shot.path);
    if (!shots.length || !grid.cell) return;
    grid.warmProxies(
      shots.map((s) => ({ path: s.path, in: s.in, out: s.out })),
      Math.round(((grid.cell * 9) / 16) * (window.devicePixelRatio || 1)),
    );
  }, [coll, grid.cell, grid.warmProxies]);

  // Id de segment STABLE par plan (clé + état de lecture) → les cartes ne remontent pas.
  const segIds = useRef(new Map<string, number>());
  const segIdFor = (sid: string) => { let n = segIds.current.get(sid); if (n == null) { n = nextSegId(); segIds.current.set(sid, n); } return n; };

  const allTags = useMemo(() => collectTags(coll?.shots ?? []), [coll]);
  const displayed = useMemo(() => sortShots(filterShots(coll?.shots ?? [], filter), sort), [coll, filter, sort]);
  const items = useMemo(
    () => displayed.map((shot) => ({ shot, seg: { id: segIdFor(shot.id!), in: shot.in, out: shot.out, inFrame: shot.inFrame, outFrame: shot.outFrame } })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [displayed],
  );

  // Cibles des traitements DE FOND (préchauffe des aperçus) : la sélection, sinon tout — préparer
  // toute la collection sans rien sélectionner est le cas nominal.
  const targets = (): CollectionShot[] => {
    const list = (coll?.shots ?? []).filter((shot) => shot.path);
    return sel.size ? list.filter((s) => s.id && sel.has(s.id)) : list;
  };
  // Cibles des actions qui ÉCRIVENT ailleurs (montage timeline, export fichier) : la sélection et
  // rien d'autre. Comme au Découpage, on n'envoie jamais une collection entière sur un clic distrait.
  const selectedShots = (): CollectionShot[] => (coll?.shots ?? []).filter((s) => s.path && s.id && sel.has(s.id));
  // Cibles des pré-générations. Sans sélection, elles suivent la liste VIVANTE (ref réécrite à chaque
  // rendu) : un rechargement de la collection pendant un run le fait suivre au lieu de le laisser sur
  // la liste du clic. Une sélection, elle, est gelée au clic — cf. TimelineLiveView.
  const shotsRef = useRef<CollectionShot[]>([]);
  shotsRef.current = (coll?.shots ?? []).filter((shot) => shot.path);
  const proxyRange = (s: CollectionShot) => ({ path: s.path, in: s.in, out: s.out });
  const thumbRange = (s: CollectionShot) => ({ path: s.path, in: s.in, out: s.out, inFrame: s.inFrame, fps: s.fps });
  const proxyTargets = () => (sel.size ? targets().map(proxyRange) : () => shotsRef.current.map(proxyRange));
  const thumbTargets = () => (sel.size ? targets().map(thumbRange) : () => shotsRef.current.map(thumbRange));

  // Click / Ctrl+click toggles, Shift+click extends from the anchor (last card clicked). The order is
  // read from a ref rewritten each render: memoized cards keep the callback they first received.
  const anchorRef = useRef<string | null>(null);
  const orderRef = useRef<string[]>([]);
  function toggle(sid?: string, mods?: ToggleMods) {
    if (!sid) return;
    setSel((s) => {
      const r = nextSelection(s, orderRef.current, anchorRef.current, sid, mods);
      anchorRef.current = r.anchor;
      return r.selection;
    });
  }

  // Édition optimiste des méta d'un plan (note/label/tags/annotation) : maj locale immédiate + persiste.
  function patchShot(shotId: string, patch: CollectionShotPatch) {
    if (sharedProjectId) {
      // Chacun gère SES contributions ; celles des autres demandent la délégation du propriétaire
      // (cf. useSharedCollection.canEdit). Un lecteur ne touche à rien.
      if (!shared.canEdit(shotId)) return;
      void patchSharedShot(sharedProjectId, shotId, patch).then(shared.refresh).catch((cause) => setError(collabErrorText(cause, tr("share.failed"))));
      return;
    }
    setColl((c) => c ? { ...c, shots: c.shots.map((s) => {
      if (s.id !== shotId) return s;
      const n = { ...s };
      if (patch.tags !== undefined) n.tags = patch.tags;
      if (patch.label !== undefined) n.label = patch.label;
      if (patch.rating !== undefined) n.rating = patch.rating ?? undefined;
      if (patch.note !== undefined) n.note = patch.note ?? undefined;
      return n;
    }) } : c);
    void nr.collections?.updateShot(id, shotId, patch);
  }

  async function removeShot(shotId?: string) {
    if (sharedProjectId && shotId) { shared.hide(shotId); return; }
    if (!shotId || !coll) return;
    const s = coll.shots.find((x) => x.id === shotId);
    if (s) setUndoStack((st) => [...st, s]);           // mémorise pour Ctrl+Z (annulation)
    await nr.collections?.removeShot(coll.id, shotId);
    setSel((prev) => { const n = new Set(prev); n.delete(shotId); return n; });
    setOpenShot((cur) => (cur?.id === shotId ? null : cur));
    toast.ok(tr("detail.removed", { name: s?.name || tr("detail.shotWord") }));
    await reload();
    await loadCollections();
  }

  // Annule le dernier retrait : ré-ajoute le plan mémorisé (dédup côté core, fidèle : tags/label/note).
  async function undoRemove() {
    if (sharedProjectId) { shared.restoreHidden(); return; }
    if (!coll || !undoStack.length) return;
    const last = undoStack[undoStack.length - 1];
    setUndoStack((st) => st.slice(0, -1));
    await nr.collections?.addShots(coll.id, [last]);
    toast.ok(tr("detail.restored", { name: last.name || tr("detail.shotWord") }));
    await reload();
    await loadCollections();
  }
  // Ctrl+Z (hors saisie) → annule le dernier retrait.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const el = document.activeElement;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); void undoRemove(); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [undoStack, coll]);

  const block = (s: CollectionShot) => ({ filePath: s.path, inFrame: s.inFrame, outFrame: s.outFrame ?? null, fps: s.fps });

  async function addOne(s: CollectionShot) {
    const r = await target.build(coll?.name || "Collection", [block(s)]);
    if (!r.ok && r.error) setError(r.error);
    return { ok: r.ok, error: r.error };
  }
  async function toTimeline() {
    const list = selectedShots();
    if (!list.length || !coll) return;
    setError(null); setBusy(tr("detail.mounting"));
    const r = await target.build(coll.name, list.map(block));
    setBusy(null);
    if (r.ok) toast.ok(tr("detail.toTimelineOk", { count: r.count ?? list.length, timeline: r.timeline }));
    else setError(r.error || tr("detail.timelineFailed"));
  }

  async function archiveNow() {
    if (!coll || archiving) return;
    setArchiving(true); setError(null);
    const r = await archiveCollection(coll.id, {});
    setArchiving(false);
    if (r.ok) { toast.ok(tr("detail.archived")); await reload(); }
    else setError(r.error || tr("detail.archiveFailed"));
  }

  // Le lecteur n'ouvre AUCUN plan de lui-même : ouvrir la collection lançait la lecture en boucle
  // d'un plan que personne n'avait demandé, pendant que la grille jouait déjà ses aperçus. Le
  // Découpage attend un plan, et son lecteur vide (icône de lecture) dit ce qu'il attend.

  // Double-clic (ou bouton lecture / menu contextuel) sur une carte : ouvre le plan dans le lecteur
  // de droite, en dépliant le panneau s'il était replié — sans ça le double-clic n'aurait l'air de
  // rien faire.
  function openInPlayer(shot: CollectionShot) {
    setOpenShot(shot);
    if (!sidePanel) toggleSide(true);
  }

  // Colonnes TENUES (cf. gridMetrics) : rétrécir le panneau rétrécit les vignettes, il n'en passe
  // pas une à la ligne.
  const gridStyle = gridContainerStyle(grid.actualCols || grid.cols, grid.cell);
  // Rang du plan ouvert dans la grille AFFICHÉE (tri/filtre compris) → repère « n/N » du lecteur.
  const openPosition = openShot ? items.findIndex(({ shot }) => shot.id === openShot.id) + 1 : 0;

  const selCount = sel.size;
  const verb = selCount ? `(${selCount})` : tr("detail.all");
  const visibleIds = items.map(({ shot }) => shot.id).filter((sid): sid is string => !!sid);
  orderRef.current = visibleIds;
  const selectAllVisible = () => setSel(selCount ? new Set() : new Set(visibleIds));
  const gridKeys = gridKeyHandler({ selectAll: () => setSel(new Set(visibleIds)), clear: () => setSel(new Set()), hasSelection: selCount > 0 });
  const inspected = selCount === 1 ? (coll?.shots.find((s) => s.id && sel.has(s.id)) ?? null) : null;
  // Suggestions de tags = tags de la collection + registre global (réutilisation cross-collections).
  const tagSuggestions = useMemo(() => [...new Set([...allTags, ...collectionTags])].sort((a, b) => a.localeCompare(b, uiLocale())), [allTags, collectionTags]);
  // Plans ciblés par l'export du panneau (sélection ou tout).
  const panelExportClips = (): ExportClipInput[] => selectedShots().map((s) => ({ input: s.path, start: s.in, end: s.out }));

  // The inspector edits shot metadata: for a shot this account cannot edit, say so instead of hiding it.
  const readOnlyInspect = !!(inspected?.id && sharedProjectId && !shared.canEdit(inspected.id));

  const meta: CollectionMeta | null = coll ? {
    id: coll.id, name: coll.name, color: coll.color, icon: coll.icon, count: coll.shots.length, updatedAt: coll.updatedAt,
    description: coll.description, collTags: coll.tags, folderId: coll.folderId, archive: coll.archive,
    archived: !!coll.archive?.lastAt, autoSync: !!coll.archive?.autoSync,
    collaboration: localColl?.collaboration ?? null,
  } : null;

  return (
    <div ref={rootRef} className="flex h-full flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-border px-4 py-2">
        <Button variant="ghost" size="icon-sm" aria-label={tr("common:action.back")} onClick={closeCollection}><NetsuIcon name="back" className="size-4" /></Button>
        {coll && <CollectionGlyph icon={coll.icon} color={coll.color} size={26} />}
        <div className="min-w-0 max-w-[40%]">
          {/* Le compte de plans et la sélection vivent sur le bouton de sélection (comme au
              Découpage) ; il ne reste ici que le total, et seulement si un filtre en cache. */}
          <div className="truncate text-[13px] font-medium leading-tight">{coll?.name ?? "…"}</div>
          {displayed.length !== (coll?.shots.length ?? 0) && (
            <div className="text-[11px] leading-tight text-muted-foreground">{tr("detail.ofTotal", { count: coll?.shots.length ?? 0 })}</div>
          )}
        </div>
        {/* Le crayon modifie CE dossier : il se tient contre son nom, pas à l'autre bout de la barre
            au milieu d'outils qui parlent de la grille. */}
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" size="icon-sm" onClick={() => openEditor(false)} aria-label={tr("common:action.edit")} className="shrink-0 text-muted-foreground" />}>
            <NetsuIcon name="edit" className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>{tr("detail.editFolder")}</TooltipContent>
        </Tooltip>
        {sharedProjectId && (
          <Tooltip>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Badge variant={readOnly ? "outline" : "secondary"} className="gap-1">
                <NetsuIcon name="collab" className="size-3" /> {tr(roleKey)}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>{tr(readOnly ? "share.readOnlyTip" : "share.badge")}</TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" size="icon-sm" onClick={() => openEditor(true)} aria-label={tr("share.action")} className="shrink-0 text-muted-foreground" />}>
            <NetsuIcon name="collab" className="size-3.5" />
          </TooltipTrigger>
          <TooltipContent>{tr("share.actionHint")}</TooltipContent>
        </Tooltip>
        <div className="flex-1" />
        <div className="flex h-8 items-center gap-0.5 rounded-md border border-border bg-card px-1 text-xs">
          <Tooltip>
            <TooltipTrigger render={<span className="mr-0.5 inline-flex" />}>
              <NetsuIcon name="grid-columns" className="size-3.5 text-muted-foreground" />
            </TooltipTrigger>
            <TooltipContent>{tr("detail.thumbSize")}</TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={tr("common:action.decrease")} onClick={() => grid.setCols(stepCols(grid.actualCols, -1, grid.maxCols))} disabled={!canFewerCols(grid.actualCols)} />}>
              <NetsuIcon name="remove" className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{tr("common:action.decrease")}</TooltipContent>
          </Tooltip>
          <span className="min-w-5 text-center tabular-nums">{grid.actualCols}</span>
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" size="icon-xs" aria-label={tr("common:action.increase")} onClick={() => grid.setCols(stepCols(grid.actualCols, 1, grid.maxCols))} disabled={!canMoreCols(grid.actualCols, grid.maxCols)} />}>
              <NetsuIcon name="add" className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{tr("common:action.increase")}</TooltipContent>
          </Tooltip>
        </div>
        {connected && !!items.length && <TimelineTargetSelect target={target} />}
        {/* Export par PROFIL, accessible sans ouvrir le lecteur (le panneau de droite est fermé par
            défaut) : même bouton et mêmes profils que le Découpage et la Recherche. Il porte AUSSI
            le montage vers la timeline — c'est le profil qui décide (`timeline_import`), d'où le
            retrait du clap : un second bouton faisait le travail d'un des choix du sélecteur. */}
        {!!items.length && (
          <ExportButton clips={panelExportClips} baseName={coll?.name || "collection"} onTimelineImport={toTimeline} disabled={!!busy || selCount === 0} compact />
        )}
        {coll?.archive?.dir && (
          <Tooltip>
            <TooltipTrigger render={<Button size="sm" variant="outline" onClick={archiveNow} disabled={archiving} aria-label={tr("archive.onDisk")} className="h-8 text-xs text-muted-foreground" />}>
              {archiving ? <Spinner className="size-3.5" /> : <NetsuIcon name="disk" className="size-3.5" />}
            </TooltipTrigger>
            <TooltipContent>{tr("detail.archiveDiskHint")}</TooltipContent>
          </Tooltip>
        )}
      </div>

      <div className={"flex min-h-0 flex-1 px-4 " + (narrow ? "flex-col" : "")}>
      {/* Colonne GAUCHE : barre d'outils de la grille PUIS la grille — exactement la disposition du
          Découpage. Ces outils vivaient dans l'entête de la vue, donc au-dessus du lecteur, qui
          démarrait deux rangées plus bas que sa grille pour des réglages qui ne le concernent pas. */}
      <div className="flex min-h-0 flex-1 flex-col pr-1">
        <div className="flex shrink-0 flex-wrap items-center gap-2 py-1.5">
          {(coll?.shots.length ?? 0) > 0 && (<>
            {/* Champ de recherche COURT : il partage sa ligne avec les tags et tous les outils de
                grille ; pleine largeur, il repoussait le reste sur une seconde rangée. */}
            <div className="relative w-40 shrink-0">
              <NetsuIcon name="search" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
              <Input value={filter.q} onChange={(e) => setFilter((f) => ({ ...f, q: e.target.value }))} placeholder={tr("detail.searchPlaceholder")} className="h-8 pl-8" />
            </div>
            <Select value={sort} onValueChange={(v) => setSort(v as CollSortKey)}>
              <SelectTrigger size="sm" className="w-auto gap-1.5" aria-label={tr("detail.sortShots")}>
                <NetsuIcon name="sort" className="size-3.5 shrink-0 text-muted-foreground" />
                <SelectValue>{tr(SORT_LABELS[sort])}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {SORT_KEYS.map((k) => <SelectItem key={k} value={k}>{tr(SORT_LABELS[k])}</SelectItem>)}
              </SelectContent>
            </Select>
            {allTags.length > 0 && (
              <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                <NetsuIcon name="tag" className="size-3.5 shrink-0 text-muted-foreground" />
                {allTags.map((t) => {
                  const on = filter.tags.includes(t);
                  return (
                    <Toggle key={t} size="sm" variant="outline" pressed={on} onPressedChange={() => toggleTag(t)}
                      className="h-5 min-w-0 shrink-0 rounded-full px-2 text-[11px] text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary/15 aria-pressed:text-primary">
                      {t}
                    </Toggle>
                  );
                })}
              </div>
            )}
          </>)}
          <div className="flex-1" />
          {!!items.length && (
            /* Indicateur UNIQUE de sélection : porte le compte ET sert de bascule tout/rien (même
               contrôle qu'au Découpage et dans Timeline Live). */
            <Tooltip>
              <TooltipTrigger render={
                <Button size="sm" variant="outline" onClick={selectAllVisible} aria-label={selCount ? tr("detail.deselectAll") : tr("detail.selectAll")}
                  className={"h-8 gap-1.5 text-xs " + (selCount ? "border-primary/40 text-primary" : "text-muted-foreground")} />
              }>
                <NetsuIcon name="cut-select" on={selCount > 0} className="size-3.5" />
                <span className="tabular-nums">
                  {tr("detail.shotCount", { count: items.length })}{selCount ? tr("detail.selCount", { count: selCount }) : ""}
                </span>
              </TooltipTrigger>
              <TooltipContent>{selCount ? tr("detail.deselectAll") : tr("detail.selectAll")}</TooltipContent>
            </Tooltip>
          )}
          {!!items.length && (<>
            {/* Vignettes puis aperçus : deux files SÉPARÉES côté core (CPU / GPU), donc les deux
                boutons peuvent tourner en même temps. Re-clic = arrêt. */}
            <Tooltip>
              <TooltipTrigger render={
                <Button size="sm" variant="outline"
                  onClick={() => grid.generateThumbs(thumbTargets())}
                  className={"h-8 text-xs " + (grid.thumbsGen ? "border-destructive/40 text-destructive hover:text-destructive" : "text-muted-foreground")} />
              }>
                {grid.thumbsGen
                  ? <><NetsuIcon name="chat-stop" className="size-3.5" /> {grid.thumbsGen.done}/{grid.thumbsGen.total}</>
                  : <NetsuIcon name="image" className="size-3.5" />}
              </TooltipTrigger>
              <TooltipContent>{grid.thumbsGen ? tr("detail.stopGen") : tr("detail.genThumbs", { verb })}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger render={
                <Button size="sm" variant="outline"
                  onClick={() => grid.generateProxies(proxyTargets())}
                  className={"h-8 text-xs " + (grid.proxyGen ? "border-destructive/40 text-destructive hover:text-destructive" : "text-muted-foreground")} />
              }>
                {grid.proxyGen
                  ? <><NetsuIcon name="chat-stop" className="size-3.5" /> {grid.proxyGen.done}/{grid.proxyGen.total}</>
                  : <NetsuIcon name="zap" className="size-3.5" />}
              </TooltipTrigger>
              <TooltipContent>{grid.proxyGen ? tr("detail.stopGen") : tr("detail.pregen", { verb })}</TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger render={
                <Toggle size="sm" variant="outline" pressed={grid.gridPlay} onPressedChange={setGridPlayback} aria-label={tr("detail.autoplay")}
                  className="text-xs text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary/15 aria-pressed:text-primary aria-pressed:hover:bg-primary/15" />
              }>
                <NetsuIcon name="play" className="size-3.5" />
              </TooltipTrigger>
              <TooltipContent>{tr("detail.autoplayHint")}</TooltipContent>
            </Tooltip>
          </>)}
          {/* Ouverture du lecteur EN DERNIER : il borde la colonne, donc il touche le panneau qu'il
              ouvre — le bouton et sa cible sont voisins. */}
          <Tooltip>
            <TooltipTrigger render={
              <Toggle size="sm" variant="outline" pressed={sidePanel} onPressedChange={toggleSide} aria-label={tr("detail.player")}
                className="text-xs text-muted-foreground aria-pressed:border-primary aria-pressed:bg-primary/15 aria-pressed:text-primary aria-pressed:hover:bg-primary/15" />
            }>
              <NetsuIcon name="panel-right-toggle" on={sidePanel} className="size-3.5" />
            </TooltipTrigger>
            <TooltipContent>{tr("detail.playerHint")}</TooltipContent>
          </Tooltip>
        </div>

      {/* Grille : même géométrie que le Découpage — la densité EST le nombre de colonnes, tenu quelle
          que soit la largeur (cf. gridMetrics). */}
      {/* Pinned with the panel closed: the grid owns the right edge — it breaks out of the 20px
          gutter (px-4 + pr-1) so its scrollbar sits against the window like a real one. */}
      <div ref={grid.gridScrollRef} onKeyDown={gridKeys} className={"min-h-0 flex-1 overflow-x-hidden overflow-y-auto pl-1 pr-2 pb-4 pt-1.5" + (pinned && !sidePanel ? " -mr-5" : "")}>
        {loading ? (
          <div className="grid gap-3" style={gridStyle}>
            {Array.from({ length: 12 }).map((_, i) => <Skeleton key={i} className="aspect-video w-full rounded-xl" />)}
          </div>
        ) : loadError && !coll ? (
          <LoadError className="mt-3" title={tr("loadError.detail")} cause={loadError} onRetry={() => void reload()} />
        ) : !items.length ? (
          <Card className="mt-3 flex flex-col items-center gap-2 p-12 text-center text-sm text-muted-foreground">
            <NetsuIcon name="collections-empty" className="h-8 w-8" />
            <span>{(coll?.shots.length ?? 0) ? tr("detail.noMatch") : tr("detail.emptyFolder")}</span>
          </Card>
        ) : (
          <RangeSelectionProvider shots={selectedShots}>
          <div className="grid gap-3" style={gridStyle}>
            {items.map(({ shot, seg }, i) => {
              const nameKey = labelNameKey(shot.label);
              if (sharedProjectId && !shot.path) return (
                <Card key={seg.id} className="flex aspect-video flex-col items-center justify-center gap-2 p-3 text-xs">
                  <span className="max-w-full truncate">{shot.name || tr("detail.shotWord")}</span>
                  <span className="text-muted-foreground">{tr("share.missingMedia")}</span>
                  <Button size="sm" variant="outline" onClick={shared.retry}>{tr("share.retry")}</Button>
                  <Button size="sm" variant="ghost" onClick={() => shared.hide(shot.id!)}>{tr("share.hideLocal")}</Button>
                </Card>
              );
              return (
                <div key={seg.id} className="min-w-0">
                <ShotCard
                  key={seg.id}
                  seg={seg} index={i} clipPath={shot.path}
                  active={!!shot.id && openShot?.id === shot.id}
                  selected={!!shot.id && sel.has(shot.id)}
                  play={grid.gridPlay}
                  getProxy={(h, tok, prio) => grid.getProxy(shot.path, seg.in, seg.out, prio ?? "high", h, tok)}
                  bustProxy={() => grid.bust(shot.path, seg.in, seg.out)}
                  peekProxy={() => grid.peekProxy(shot.path, seg.in, seg.out)}
                  onPlay={() => openInPlayer(shot)}
                  onToggle={(mods) => toggle(shot.id, mods)}
                  onAddToTimeline={connected ? () => addOne(shot) : undefined}
                  onRemove={() => removeShot(shot.id)}
                  rangerShots={[shot]}
                  alwaysChrome={pinned}
                  dur={fmt(shot.out - shot.in)}
                  labelColor={labelColor(shot.label)}
                  labelName={nameKey ? tr(nameKey) : undefined}
                  rating={shot.rating}
                  tagCount={shot.tags?.length}
                />
                {sharedProjectId && <div className="flex flex-wrap gap-1 pt-1">
                  <Button size="sm" variant="ghost" onClick={() => shared.hide(shot.id!)}>{tr("share.hideLocal")}</Button>
                  {shared.canRemove(shot.id!)
                    ? <Button size="sm" variant="ghost" className="text-destructive"
                      onClick={() => void shared.remove(shot.id!).catch((cause) => setError(collabErrorText(cause, tr("share.failed"))))}>{tr("share.removeGlobal")}</Button>
                    : <Tooltip>
                      <TooltipTrigger render={<span className="inline-flex" />}>
                        <Button size="sm" variant="ghost" disabled className="text-destructive">{tr("share.removeGlobal")}</Button>
                      </TooltipTrigger>
                      <TooltipContent>{tr("share.readOnlyTip")}</TooltipContent>
                    </Tooltip>}
                </div>}
                </div>
              );
            })}
          </div>
          </RangeSelectionProvider>
        )}
      </div>
      {/* Selected shot editor: inside the grid column, so the player beside it keeps its full height. */}
      {inspected && inspected.id && (!sharedProjectId || shared.canEdit(inspected.id)) && (
        <ShotInspector shot={inspected} suggestions={tagSuggestions} onPatch={(p) => patchShot(inspected.id!, p)} onClose={() => setSel(new Set())} />
      )}
      </div>

        {/* Lecteur fermé : son trait reste, et reprend les mêmes gestes à l'envers — molette ou
            glissé vers la GAUCHE le rouvre (cf. Découpage). */}
        {!sidePanel && !narrow && (
          <div role="separator" aria-orientation="vertical" aria-label={tr("detail.player")} tabIndex={0}
            ref={edgeRef}
            onPointerDown={startEdgeDrag}
            onDoubleClick={() => toggleSide(true)}
            onKeyDown={(e) => { if (e.key === "ArrowLeft") { e.preventDefault(); toggleSide(true); } }}
            className="group relative w-px shrink-0 touch-none self-stretch cursor-col-resize bg-border/60 transition-colors hover:bg-primary outline-none focus-visible:bg-primary">
            <div className="absolute inset-y-0 -left-1.5 -right-1.5" />
            <NetsuIcon name="grip" className="pointer-events-none absolute left-1/2 top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
          </div>
        )}

        {sidePanel && (
        <div className={"flex min-h-0 bg-background " + (narrow ? "order-first w-full shrink-0 flex-col" : "h-full shrink-0")}>
          {/* poignée : glisser pour élargir/rétrécir le lecteur (comme le Découpage). Inutile en
              colonne, où le lecteur prend toute la largeur. */}
          {!narrow && (
          <div role="separator" aria-orientation="vertical" aria-label={tr("detail.resize")} tabIndex={0}
            ref={handleRef}
            onPointerDown={startPanelDrag}
            onKeyDown={onHandleKeyDown}
            className="group relative w-px shrink-0 touch-none self-stretch cursor-col-resize bg-border transition-colors hover:bg-primary outline-none focus-visible:bg-primary">
            {/* Zone de PRÉHENSION élargie mais SANS largeur de layout : la grille et le lecteur
                restent collés au trait, seul le curseur dispose de quelques pixels de chaque côté. */}
            <div className="absolute inset-y-0 -left-1.5 -right-1.5" />
            <NetsuIcon name="grip" className="pointer-events-none absolute left-1/2 top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
          </div>
          )}
          {/* Rognage ouvert → lecteur du panneau suspendu (sinon il continue de tourner derrière la modale). */}
          <CollectionSidePanel
            width={asideW}
            narrow={narrow}
            shot={openShot}
            position={openPosition}
            total={items.length}
            name={coll?.name || "collection"}
            exportClips={panelExportClips}
            onTimelineImport={toTimeline}
            getProxy={(p, i, o, prio) => grid.getProxy(p, i, o, prio)}
            playerApi={playerApi}
          />
        </div>)}
      </div>

      {/* Bandeau d'état en PIED de vue, comme au Découpage : au-dessus de la grille il repoussait
          les vignettes vers le bas à chaque message. */}
      {(error || shared.error || shared.hiddenCount > 0 || undoStack.length > 0 || readOnlyInspect) && (
        <div className="flex shrink-0 items-center gap-2 border-t border-border px-4 py-1.5 text-xs">
          {readOnlyInspect && <span className="inline-flex items-center gap-1 text-muted-foreground"><NetsuIcon name="collab" className="size-3" /> {tr("share.readOnlyTip")}</span>}
          {error && <span className="text-destructive">{error}</span>}
          {shared.error && <span className="text-destructive">{shared.error}</span>}
          {shared.hiddenCount > 0 && <Button size="sm" variant="ghost" onClick={shared.restoreHidden}>{tr("share.restoreHidden", { count: shared.hiddenCount })}</Button>}
          {undoStack.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => void undoRemove()} className="ml-auto text-xs text-muted-foreground">
              <NetsuIcon name="cut-undo" className="size-3" /> {tr("detail.undoRemove")}
            </Button>
          )}
        </div>
      )}

      {meta && <FolderEditor open={editing} onOpenChange={(v) => { setEditing(v); if (!v) void reload(); }} editing={meta} expandShare={editShare} />}
    </div>
  );
}
