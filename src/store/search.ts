// Slice recherche de plans (SigLIP 2) : requête texte/réfs/négatif, score esthétique, dedup,
// clustering, recherche par visage, indexation (plans + visages) et ajout des plans à la timeline.
import type { StateCreator } from "zustand";
import i18n from "@/i18n";
import {
  nr, type SearchHit, type SearchStatus, type SearchRef,
  type DedupGroup, type ClusterGroup, type ProjectScopeList, type MotionFilter, type DetectModel,
} from "@/lib/bridge";
import { hostBuildTimeline } from "@/lib/host";
import { parseMentions } from "@/components/search/mentions";
import type { AppState } from "./index";
import { basename } from "./types";
import { detectionOptionsFor } from "@/lib/detection";
import { DEFAULT_FRAMES, type SamplingFrames } from "@/lib/sampling";
import { batchCeiling, batchProgress, createSmoothProgress } from "@/lib/smoothProgress";
import { warmGenerateThumbs } from "@/lib/thumbCache";
import { thumbTime } from "@/lib/utils";
import { errorText } from "@/lib/errorText";

// Un daemon python qui meurt en plein clip (VRAM saturée, traceback, watchdog) ne fait échouer que
// CE clip : le suivant relance un process neuf. On retente donc une fois avant de compter l'échec —
// sans ça, une mort passagère laissait des trous dans l'index sans que rien ne les rattrape.
async function withDaemonRetry<T extends { daemonDown?: boolean }>(run: () => Promise<T>, canceled: () => boolean): Promise<T> {
  const first = await run();
  if (!first.daemonDown || canceled()) return first;
  return run();
}

/** A job stopped with the Stop button comes back `canceled`: a stop, not a failure. */
function isCanceled(result: { canceled?: boolean }) { return !!result.canceled; }

// Progression d'indexation coalescée sur une frame d'animation. Le sidecar python émet STAGE:prog
// très souvent (parfois des dizaines de lignes/s) ; sans throttle, chaque ligne ferait un set() →
// re-render de tout l'arbre → la sidebar et la navigation se figent pendant une tâche. On accumule
// le dernier état (en fusionnant phase + pct) et on ne pousse qu'une fois par frame.
// Un coalesceur PAR flux d'indexation (plans + visages) → les deux barres avancent en même temps
// sans que l'une écrase l'autre (indexation concurrente).
let pendingProg: { pct: number | null; phase?: string } | null = null;
let progRaf = 0;
let pendingFace: { pct: number | null; phase?: string } | null = null;
let faceRaf = 0;

// Profondeur de recherche : on récupère un grand top-k d'un coup (le backend clampe à la taille
// de l'index, coût marginal) et la grille pagine à l'AFFICHAGE (« Afficher plus ») — dedup et
// groupes travaillent ainsi sur l'ensemble, pas sur une première page.
export const SEARCH_TOP_K = 400;
export type SearchScope = "project" | "all";

// Opening and ending songs of an anime episode sit in its first and last ~2.5 minutes.
export const EPISODE_EDGE_SEC = 150;
export const NO_MOTION_FILTER: MotionFilter = { at: "any", subject: [], camera: [] };
export const motionFilterActive = (f: MotionFilter) => f.subject.length > 0 || f.camera.length > 0;

function readMotionFilter(): MotionFilter {
  try {
    const raw = JSON.parse(localStorage.getItem("nr.search.motion") || "null") as Partial<MotionFilter> | null;
    if (!raw) return NO_MOTION_FILTER;
    return {
      at: raw.at === "start" || raw.at === "end" ? raw.at : "any",
      subject: Array.isArray(raw.subject) ? raw.subject.filter((x) => typeof x === "string") : [],
      camera: Array.isArray(raw.camera) ? raw.camera.filter((x) => typeof x === "string") : [],
    };
  } catch { return NO_MOTION_FILTER; }
}

export type IndexConcurrency = "auto" | 1 | 2 | 3;
export const INDEX_CONCURRENCY_CHOICES: IndexConcurrency[] = ["auto", 1, 2, 3];

function readIndexConcurrency(): IndexConcurrency {
  try {
    const raw = localStorage.getItem("nr.search.concurrency");
    const n = Number(raw);
    if (n === 1 || n === 2 || n === 3) return n;
  } catch { /* noop */ }
  return "auto";
}

// Never more workers than rushes; "auto" asks the core how many models free VRAM holds (capped at 3).
async function resolveConcurrency(mode: IndexConcurrency, total: number): Promise<number> {
  let n = 1;
  if (mode === "auto") {
    try { n = Math.round(await nr.indexConcurrency()); } catch { n = 1; }
  } else n = mode;
  return Math.max(1, Math.min(3, total, n || 1));
}

export function searchScopePaths(state: Pick<AppState, "searchScope" | "clips" | "scopePaths">): string[] | undefined {
  if (state.searchScope === "all") return undefined;
  // Portée = rushs des projets sélectionnés (registre core). Tant qu'elle n'est pas résolue (premier
  // rendu, projet jamais enregistré), on retombe sur le Media Pool chargé : jamais de portée vide.
  const paths = new Set(state.scopePaths);
  if (!paths.size) for (const clip of state.clips) if (clip.path) paths.add(clip.path);
  return [...paths];
}

// Visage de référence choisi au picker : image source + bbox du visage cliqué (+ domaine du
// moteur qui l'a détecté). bbox absent = image entière (aucun visage détecté → repli backend).
export interface FaceRef {
  path: string;
  bbox?: [number, number, number, number];
  domain?: "anime" | "real";
  thumb?: string | null;
}

// A face picked in the Faces hub: an indexed face, shown as a chip under the search bar. Its shots
// are the search pool; words typed in the bar rank them, like an @character mention.
export interface FacePin {
  file_path: string;
  scene_index: number;
  face_index: number;
  domain: "anime" | "real";
  thumb?: string | null;
}

export interface SearchSlice {
  searchQuery: string;            // en-tête de la dernière requête exécutée
  posQuery: string;               // texte positif en cours de saisie (champ contrôlé)
  searchHits: SearchHit[];
  searching: boolean;
  searchError: string | null;
  searchNotice: string | null;    // avertissement qui n'empêche PAS d'afficher les résultats (mention inconnue…)
  searchStatusInfo: SearchStatus | null;                  // {clips, frames} indexés
  searchScope: SearchScope;                               // projets sélectionnés (défaut) ou index global
  projectScope: ProjectScopeList | null;                  // projets connus du registre (null = pas encore lu)
  projectScopeOpen: boolean;                              // panneau latéral de sélection des projets
  selectedProjects: string[];                             // projets inclus dans la portée ([] = projet courant)
  scopePaths: string[];                                   // rushs de la portée, résolus depuis le registre
  // filePct = progress of the CURRENT file (sequential runs): a 26-rush batch gives one file under 4 %
  // of the batch bar, which then looks frozen for minutes while the file is being worked on.
  indexBusy: { file: string; pct: number; done: number; total: number; phase: string; ts: number; filePct?: number } | null;
  faceBusy: { file: string; pct: number; done: number; total: number; phase: string; ts: number; filePct?: number } | null;   // indexation VISAGES (indépendante des plans)
  indexCancel: boolean;           // demande d'arrêt : la boucle d'indexation (plans) s'arrête au clip suivant
  faceCancel: boolean;            // idem pour l'indexation des visages (annulation indépendante)
  // Rushes indexed at the same time: "auto" lets the core pick from free VRAM (max 3), a number forces it.
  indexConcurrency: IndexConcurrency;

  // Contrôles de recherche avancée (Tier A/B).
  scoreThreshold: number;         // 0..1 : filtre d'AFFICHAGE (slider) — ne réinterroge pas le backend
  negativeQuery: string;          // requête négative (« plages SANS personne »)
  refs: SearchRef[];              // bac de références : image→image (1) / moodboard (N)
  motionFilter: MotionFilter;     // keeps shots that open/close moving this way (persisted)
  skipEpisodeEdges: boolean;      // leaves out the opening/ending of each rush (persisted)
  sortMode: "relevance" | "quality";
  resultView: "flat" | "clusters" | "dedup";
  clusters: ClusterGroup[];
  dedupGroups: DedupGroup[];
  analyzing: boolean;             // dedup/cluster en cours

  // Mode visage : réfs = visages CHOISIS au picker (image → visages détectés → clic sur le bon).
  faceMode: boolean;              // derniers résultats = recherche visage (adapte l'en-tête des résultats)
  facePicker: boolean;            // picker de visages de référence ouvert
  faceRefs: FaceRef[];            // visages sélectionnés (multi-images du même perso supporté)
  facePins: FacePin[];            // indexed faces narrowing the search (chips under the bar)
  // Hub Visages : grande fenêtre à onglets — « Détectés » (galerie des visages indexés) +
  // « Personnages » (roster nommé). Ouvre sur l'onglet demandé depuis la barre de recherche.
  faceHubOpen: boolean;
  faceHubTab: "gallery" | "roster";
  faceGallery: import("@/lib/bridge").GalleryFace[] | null;   // null = pas encore chargé
  faceGalleryLoading: boolean;

  setPosQuery: (s: string) => void;
  setScoreThreshold: (v: number) => void;
  setNegativeQuery: (s: string) => void;
  setSortMode: (m: "relevance" | "quality") => void;
  setResultView: (v: "flat" | "clusters" | "dedup") => void;
  addRef: (ref: SearchRef) => void;
  addImageRefs: (paths: string[]) => void;
  removeRef: (idx: number) => void;
  clearRefs: () => void;
  setMotionFilter: (f: MotionFilter) => void;
  setSkipEpisodeEdges: (b: boolean) => void;

  refreshSearchStatus: () => Promise<void>;
  setSearchScope: (scope: SearchScope) => void;
  loadProjectScope: () => Promise<void>;                  // lit le registre + résout les chemins de la portée
  setSelectedProjects: (names: string[]) => void;
  setProjectScopeOpen: (open: boolean) => void;
  runSearch: (text?: string) => Promise<void>;          // texte + réfs + négatif + esthétique
  // `thumb` = la vignette AFFICHÉE par la carte : le backend ne renvoie plus d'image, et le bac
  // de références serait vide sans elle.
  findSimilar: (hit: SearchHit, thumb?: string | null) => Promise<void>;
  // Match cut: shots that could follow this one, searched from its LAST frame.
  findContinuation: (hit: SearchHit, thumb?: string | null) => Promise<void>;
  runDedup: (scope?: { filePath?: string }) => Promise<void>;
  runCluster: (scope?: { filePath?: string }) => Promise<void>;
  /** Resolves false when the user stopped the run. */
  indexClips: (paths: string[], force?: boolean, frames?: SamplingFrames) => Promise<boolean>;
  /** Shots, then faces on the same rushes and the same cut: the face pass reuses the shot cut. */
  indexShotsThenFaces: (paths: string[], force?: boolean, frames?: SamplingFrames) => Promise<void>;
  facesQueued: number;   // rushes waiting for their face pass behind a shot run (0 = none)
  setIndexConcurrency: (c: IndexConcurrency) => void;
  cancelIndexing: () => void;   // stoppe l'indexation des plans en cours (au prochain clip)
  cancelFaceIndexing: () => void;   // stoppe l'indexation des visages en cours
  openFacePicker: () => void;
  closeFacePicker: () => void;
  setFaceRefs: (refs: FaceRef[]) => void;
  /** `addPin`: a face clicked in the gallery joins the faces already pinned instead of replacing them. */
  openFaceHub: (tab: "gallery" | "roster", addPin?: boolean) => void;
  faceHubAddPin: boolean;
  closeFaceHub: () => void;
  setFaceHubTab: (tab: "gallery" | "roster") => void;
  refreshFaceGallery: () => void;
  /** Pins this face (replacing others, or `add` to keep them) and searches its shots; words typed next narrow them. */
  searchByIndexedFace: (ref: { file_path: string; scene_index: number; face_index: number; domain: "anime" | "real" }, thumb?: string | null, add?: boolean) => Promise<void>;
  removeFacePin: (index: number) => void;
  runFaceSearch: () => Promise<void>;  // recherche d'un personnage par les visages de référence choisis (multi)
  indexFaces: (paths: string[], force?: boolean) => Promise<boolean>;  // indexe les visages des clips ; false = arrêté
  sendHitsToTimeline: (hits: SearchHit[]) => Promise<void>;   // ajout frame-accurate à la timeline ouverte
}

// Vignettes du rush qu'on vient d'indexer, tout de suite. Un plan indexé porte déjà ses bornes :
// fabriquer son image ne coûte qu'un seek ffmpeg, sans modèle ni GPU — et c'est EXACTEMENT l'image
// du découpage, puisque l'instant est celui de `thumbTime`. Sans ce passage, la première recherche
// sur un rush frais découvrait ses cartes une par une, au rythme du défilement.
// Volontairement DÉTACHÉ : `thumbsBatch` est en file basse priorité côté core (le GPU reste aux
// proxies), l'indexation suivante n'a pas à l'attendre. Un échec ne remonte pas — la carte
// fabriquera sa vignette à l'affichage, comme n'importe quelle grille.
async function warmIndexedThumbs(path: string): Promise<void> {
  try {
    const r = await nr.searchShots(path);
    const shots = r.shots || [];
    if (!shots.length) return;
    warmGenerateThumbs(shots.map((s) => ({ path, time: thumbTime(s.start_sec, s.end_sec) })));
  } catch { /* vignettes non critiques : la grille les fabriquera à la volée */ }
}

export const createSearchSlice: StateCreator<AppState, [], [], SearchSlice> = (set, get) => {
  // Every request that fills the result grid (text, face, duplicates, groups) takes a ticket; only
  // the latest one may write. Without it a slow search landing after a faster one, or after the scope
  // changed, replaced the results on screen with those of a query nobody was looking at anymore.
  let resultSeq = 0;
  async function analyzeResults(view: "dedup" | "clusters", scope?: { filePath?: string }) {
    const st = get();
    const scenes = st.searchHits
      .filter((h) => h.score >= st.scoreThreshold)
      .map((h) => ({ file_path: h.file_path, scene_index: h.scene_index }));
    const ticket = takeTicket();
    set({ analyzing: true, searchNotice: null });
    try {
      if (view === "dedup") {
        const r = await nr.dedup(scope?.filePath ? { filePath: scope.filePath, threshold: 0.93 } : { scenes, threshold: 0.93 });
        if (!isCurrent(ticket)) return;
        if (r.error) set({ analyzing: false, resultView: "flat", searchNotice: r.error });
        else set({ analyzing: false, dedupGroups: r.groups ?? [], resultView: "dedup" });
      } else {
        const r = await nr.cluster(scope?.filePath ? { filePath: scope.filePath } : { scenes });
        if (!isCurrent(ticket)) return;
        if (r.error) set({ analyzing: false, resultView: "flat", searchNotice: r.error });
        else set({ analyzing: false, clusters: r.clusters ?? [], resultView: "clusters" });
      }
    } catch (e) {
      if (!isCurrent(ticket)) return;
      const key = view === "dedup" ? "search:store.dedupUnavailable" : "search:store.clustersUnavailable";
      set({ analyzing: false, resultView: "flat", searchNotice: i18n.t(key, { error: errorText(e) }) });
    }
  }
  const takeTicket = () => ++resultSeq;
  const isCurrent = (ticket: number) => ticket === resultSeq;
  // Shots of the pinned faces, straight from the face index (no words to rank them by).
  async function faceOnlySearch(pins: FacePin[]) {
    const ticket = takeTicket();
    set({ searching: true, searchError: null,
      searchQuery: i18n.t("search:facePins.queryLabel", { count: pins.length }),
      faceMode: true, faceChar: null, resultView: "flat", clusters: [], dedupGroups: [] });
    try {
      const r = await nr.faceSearch({
        refs: pins.map((p) => ({ file_path: p.file_path, scene_index: p.scene_index, face_index: p.face_index })),
        topK: SEARCH_TOP_K, minScore: 0, filePaths: searchScopePaths(get()),
      });
      if (!isCurrent(ticket)) return;
      set({ searching: false, searchHits: r.hits ?? [], searchError: r.error ?? null });
    } catch (e) {
      if (!isCurrent(ticket)) return;
      set({ searching: false, searchHits: [], searchError: i18n.t("search:store.faceSearchUnavailable", { error: errorText(e) }) });
    }
  }
  // Pousse la dernière progression accumulée, au plus une fois par frame (cf. pendingProg).
  const scheduleProg = (p: { pct: number | null; phase?: string }) => {
    pendingProg = pendingProg
      ? { pct: p.pct == null ? pendingProg.pct : p.pct, phase: p.phase || pendingProg.phase }
      : { pct: p.pct, phase: p.phase };
    if (progRaf) return;
    progRaf = requestAnimationFrame(() => {
      progRaf = 0;
      const pp = pendingProg;
      pendingProg = null;
      if (!pp) return;
      const b = get().indexBusy;
      if (!b) return;
      set({ indexBusy: { ...b, pct: pp.pct == null ? b.pct : pp.pct, phase: pp.phase || b.phase, ts: Date.now() } });
    });
  };
  // Idem pour l'indexation des visages (écrit dans faceBusy, coalesceur séparé).
  const scheduleFaceProg = (p: { pct: number | null; phase?: string }) => {
    pendingFace = pendingFace
      ? { pct: p.pct == null ? pendingFace.pct : p.pct, phase: p.phase || pendingFace.phase }
      : { pct: p.pct, phase: p.phase };
    if (faceRaf) return;
    faceRaf = requestAnimationFrame(() => {
      faceRaf = 0;
      const pp = pendingFace;
      pendingFace = null;
      if (!pp) return;
      const b = get().faceBusy;
      if (!b) return;
      set({ faceBusy: { ...b, pct: pp.pct == null ? b.pct : pp.pct, phase: pp.phase || b.phase, ts: Date.now() } });
    });
  };

  return {
    searchQuery: "",
    posQuery: "",
    searchHits: [],
    searching: false,
    searchError: null,
    searchNotice: null,
    searchStatusInfo: null,
    searchScope: (() => {
      try { return localStorage.getItem("nr.search.scope") === "all" ? "all" : "project"; }
      catch { return "project"; }
    })(),
    setSearchScope: (searchScope) => {
      try { localStorage.setItem("nr.search.scope", searchScope); } catch { /* noop */ }
      takeTicket();
      set({ searchScope, searchHits: [], searchQuery: "", clusters: [], dedupGroups: [], resultView: "flat", searchNotice: null, searching: false, analyzing: false, searchError: null });
      void get().refreshSearchStatus();
      void get().refreshCharacters();
      // La galerie est une PHOTO d'une portée : on l'invalide, sinon rouvrir le hub réafficherait
      // les visages de l'ancienne portée (les autres projets).
      set({ faceGallery: null });
      if (get().faceHubOpen) get().refreshFaceGallery();
    },
    projectScope: null,
    projectScopeOpen: false,
    selectedProjects: (() => {
      try { return JSON.parse(localStorage.getItem("nr.search.projects") || "[]") as string[]; }
      catch { return []; }
    })(),
    scopePaths: [],
    setProjectScopeOpen: (projectScopeOpen) => {
      set({ projectScopeOpen });
      if (projectScopeOpen) void get().loadProjectScope();
    },
    // Lit le registre projet → rushs et résout les chemins de la portée courante. Sélection vide =
    // projet ouvert dans le logiciel de montage (comportement par défaut demandé).
    loadProjectScope: async () => {
      let scope: ProjectScopeList;
      try { scope = await nr.projects(); }
      catch { return; }
      const known = new Set(scope.projects.map((p) => p.name));
      // Un projet supprimé du registre ne doit pas rester dans la sélection persistée.
      const selected = get().selectedProjects.filter((name) => known.has(name));
      const effective = selected.length ? selected : (scope.current ? [scope.current] : []);
      let paths: string[] = [];
      if (effective.length) {
        try { paths = (await nr.projectPaths(effective)).paths ?? []; } catch { paths = []; }
      }
      set({ projectScope: scope, selectedProjects: selected, scopePaths: paths });
      if (get().searchScope === "project") {
        void get().refreshSearchStatus();
        void get().refreshCharacters();
        // La galerie est une PHOTO d'une portée : on l'invalide, sinon rouvrir le hub réafficherait
      // les visages de l'ancienne portée (les autres projets).
      set({ faceGallery: null });
      if (get().faceHubOpen) get().refreshFaceGallery();
      }
    },
    setSelectedProjects: (names) => {
      const selectedProjects = [...new Set(names)];
      try { localStorage.setItem("nr.search.projects", JSON.stringify(selectedProjects)); } catch { /* noop */ }
      // Same reset as a scope change: clearing the hits but not the query showed "no results for …"
      // for a search that had simply not been run in the new scope.
      takeTicket();
      set({ selectedProjects, searchHits: [], searchQuery: "", clusters: [], dedupGroups: [], resultView: "flat", searchNotice: null, searching: false, analyzing: false, searchError: null });
      void get().loadProjectScope();
    },
    indexBusy: null,
    faceBusy: null,
    facesQueued: 0,
    indexCancel: false,
    faceCancel: false,
    indexConcurrency: readIndexConcurrency(),
    setIndexConcurrency: (indexConcurrency) => {
      try { localStorage.setItem("nr.search.concurrency", String(indexConcurrency)); } catch { /* noop */ }
      set({ indexConcurrency });
    },
    scoreThreshold: 0,
    negativeQuery: "",
    refs: [],
    motionFilter: readMotionFilter(),
    skipEpisodeEdges: (() => { try { return localStorage.getItem("nr.search.skipEdges") === "1"; } catch { return false; } })(),
    sortMode: "relevance",
    resultView: "flat",
    clusters: [],
    dedupGroups: [],
    analyzing: false,
    faceMode: false,
    facePicker: false,
    faceRefs: [],
    facePins: [],
    faceHubAddPin: false,
    faceHubOpen: false,
    faceHubTab: "gallery",
    faceGallery: null,
    faceGalleryLoading: false,

    setPosQuery: (posQuery) => set({ posQuery }),
    setScoreThreshold: (scoreThreshold) => set({ scoreThreshold }),
    setNegativeQuery: (negativeQuery) => set({ negativeQuery }),
    setSortMode: (sortMode) => set({ sortMode }),
    setResultView: (resultView) => set({ resultView }),
    addRef: (ref) => set((s) => {
      const key = (r: SearchRef) => (r.path ? `p:${r.path}` : `s:${r.file_path}#${r.scene_index}${r.edge ? `:${r.edge}` : ""}`);
      return s.refs.some((r) => key(r) === key(ref)) ? {} : { refs: [...s.refs, ref] };
    }),
    addImageRefs: (paths) => set((s) => {
      const known = new Set(s.refs.flatMap((r) => (r.path ? [r.path] : [])));
      const fresh = paths.flatMap((p): SearchRef[] =>
        known.has(p) ? [] : [{ path: p, thumb: nr.mediaUrl(p) }]
      );
      return fresh.length ? { refs: [...s.refs, ...fresh] } : {};
    }),
    removeRef: (idx) => set((s) => ({ refs: s.refs.filter((_, i) => i !== idx) })),
    clearRefs: () => set({ refs: [] }),
    // A filter change re-runs the search on screen: the filter is part of the question.
    setMotionFilter: (motionFilter) => {
      try { localStorage.setItem("nr.search.motion", JSON.stringify(motionFilter)); } catch { /* noop */ }
      set({ motionFilter });
      if (get().searchQuery && !get().faceMode) void get().runSearch();
    },
    setSkipEpisodeEdges: (skipEpisodeEdges) => {
      try { localStorage.setItem("nr.search.skipEdges", skipEpisodeEdges ? "1" : "0"); } catch { /* noop */ }
      set({ skipEpisodeEdges });
      if (get().searchQuery && !get().faceMode) void get().runSearch();
    },

    refreshSearchStatus: async () => {
      const filePaths = searchScopePaths(get());
      const s = await nr.searchStatus({ filePaths });
      set({ searchStatusInfo: s });
    },
    // Recherche unifiée : texte positif + mentions @perso + bac de réfs (mean-pool) + requête
    // négative + score esthétique. Les jetons @perso sont extraits du texte (parseMentions) →
    // charIds pour restreindre au pool des persos ; le reste = requête SigLIP.
    // minScore=0 côté backend (on récupère tout le top-k) → le slider filtre à l'AFFICHAGE, instantané.
    runSearch: async (text) => {
      const st = get();
      const { ids, mentions, cleanText, unknown } = parseMentions(text ?? st.posQuery, st.characters);
      const pos = cleanText.trim();
      const neg = st.negativeQuery.trim();
      const refs = st.refs;
      const pins = st.facePins;
      // Un « @nom » qui ne désigne personne est retiré du texte (le chercher comme un mot ordinaire
      // donnait des résultats absurdes) → on le dit, sinon le filtrage semble muet.
      const searchNotice = unknown.length
        ? i18n.t("search:store.unknownMention", { tokens: unknown.map((u) => `@${u}`).join(", ") })
        : null;
      const ticket = takeTicket();
      // A face alone: the face index answers directly, so rushes without a shot index still show.
      if (pins.length && !pos && refs.length === 0 && ids.length === 0) {
        set({ searchNotice, faceMode: true });
        await faceOnlySearch(pins);
        return;
      }
      if (!pos && refs.length === 0 && ids.length === 0 && pins.length === 0) {
        set({ searching: false, searchHits: [], searchQuery: "", resultView: "flat", searchNotice }); return;
      }
      const refLabel = (r: SearchRef) => basename(r.file_path || r.path || i18n.t("search:store.referenceFallback"));
      const bits: string[] = [];
      if (mentions.length) bits.push(mentions.map((m) => `@${m.name}`).join(" "));
      if (pins.length) bits.push(i18n.t("search:facePins.queryLabel", { count: pins.length }));
      if (pos) bits.push(pos);
      else if (!pos && refs.length) bits.push(refs.length === 1
        ? i18n.t(refs[0].edge === "end" ? "search:store.queryContinuation" : "search:store.querySimilarTo", { name: refLabel(refs[0]) })
        : i18n.t("search:store.queryMoodboard", { count: refs.length }));
      set({
        searching: true, searchError: null, searchNotice,
        searchQuery: (bits.join(" ") || i18n.t("search:store.queryDefault")) + (neg ? `  − ${neg}` : ""),
        resultView: "flat", clusters: [], dedupGroups: [], faceMode: false, faceChar: null,
      });
      try {
        const r = await nr.runSearch({
          // La langue de l'interface tranche quand la requête est trop courte pour être reconnue
          // (le sidecar cadre le prompt DANS cette langue — cf. nrsearch/qtext.py).
          text: pos, negText: neg, lang: i18n.language?.split("-")[0],
          refs: refs.map((x) => ({ path: x.path, file_path: x.file_path, scene_index: x.scene_index, edge: x.edge })),
          topK: SEARCH_TOP_K, minScore: 0, beta: 0.4, aesthetic: true,
          charIds: ids.length ? ids : undefined,
          faceRefs: pins.length ? pins.map((p) => ({ file_path: p.file_path, scene_index: p.scene_index, face_index: p.face_index })) : undefined,
          filePaths: searchScopePaths(st),
          motion: motionFilterActive(st.motionFilter) ? st.motionFilter : undefined,
          skipEdgesSec: st.skipEpisodeEdges ? EPISODE_EDGE_SEC : 0,
        });
        // Le sigmoïde calibré SigLIP donne des probas MINUSCULES sur du texte (top ~0.002 → badge
        // « 0% » partout, seuil inutilisable). On renormalise en RELATIF sur le lot renvoyé
        // (min-max, monotone → classement intact) : badge et slider redeviennent parlants.
        // UNIQUEMENT quand il y a du texte : un pool @perso SANS texte porte déjà des scores de
        // reconnaissance calibrés (0.5 = seuil moteur) → on les garde tels quels.
        let hits = r.hits ?? [];
        if (pos && hits.length > 1) {
          const scores = hits.map((h) => h.score);
          const hi = Math.max(...scores), lo = Math.min(...scores);
          if (hi > lo) hits = hits.map((h) => ({ ...h, score: (h.score - lo) / (hi - lo) }));
        }
        // Avertissements cumulés : mention inconnue (renderer) + dégradation du filtre @perso (backend).
        const notices = [searchNotice, r.notice ?? null].filter((n): n is string => !!n);
        if (!isCurrent(ticket)) return;
        set({ searching: false, searchHits: hits, searchError: r.error ?? null, searchNotice: notices.join(" · ") || null });
      } catch (e) {   // core/sidecar indispo → erreur lisible, jamais de spinner infini
        if (!isCurrent(ticket)) return;
        set({ searching: false, searchHits: [], searchError: i18n.t("search:store.searchUnavailable", { error: errorText(e) }) });
      }
    },
    findSimilar: async (hit, thumb = null) => {
      set({ refs: [{ file_path: hit.file_path, scene_index: hit.scene_index, thumb }], posQuery: "", negativeQuery: "" });
      await get().runSearch("");
    },
    findContinuation: async (hit, thumb = null) => {
      set({ refs: [{ file_path: hit.file_path, scene_index: hit.scene_index, thumb, edge: "end" }], posQuery: "", negativeQuery: "" });
      await get().runSearch("");
    },
    openFacePicker: () => set({ facePicker: true }),
    closeFacePicker: () => set({ facePicker: false }),
    setFaceRefs: (faceRefs) => set({ faceRefs }),
    // Charge (ou recharge) les visages indexés regroupés pour l'onglet « Détectés ».
    refreshFaceGallery: () => {
      set({ faceGalleryLoading: true });
      nr.faceGallery({ topK: 200, filePaths: searchScopePaths(get()) })
        .then((r) => set({ faceGallery: r.faces ?? [], faceGalleryLoading: false }))
        .catch(() => set({ faceGallery: [], faceGalleryLoading: false }));
    },
    // Hub Visages : ouvre la grande fenêtre sur l'onglet demandé. L'onglet « Détectés » charge la
    // galerie ; les deux onglets rafraîchissent roster + disponibilité des moteurs.
    openFaceHub: (tab, addPin = false) => {
      set({ faceHubOpen: true, faceHubTab: tab, faceHubAddPin: addPin });
      if (tab === "gallery") get().refreshFaceGallery();
      void get().refreshCharacters();
      void get().checkFaceEngines();
    },
    closeFaceHub: () => set({ faceHubOpen: false }),
    setFaceHubTab: (tab) => {
      set({ faceHubTab: tab });
      if (tab === "gallery" && get().faceGallery == null) get().refreshFaceGallery();
    },
    // Recherche directe par un visage DÉJÀ indexé (clic dans la galerie) : son embedding stocké sert
    // de référence — aucune photo à fournir. Résultats dans la grille (mode visage).
    searchByIndexedFace: async (ref, thumb = null, add = false) => {
      const pin: FacePin = { ...ref, thumb };
      const same = (p: FacePin) => p.file_path === pin.file_path && p.scene_index === pin.scene_index
        && p.face_index === pin.face_index && p.domain === pin.domain;
      const kept = add ? get().facePins.filter((p) => !same(p)) : [];
      set({ facePins: [...kept, pin], faceHubOpen: false });
      await get().runSearch();
    },
    removeFacePin: (index) => {
      set({ facePins: get().facePins.filter((_, i) => i !== index) });
      void get().runSearch();
    },
    // Recherche par visage : visages choisis au picker (bbox + domaine → moteur d'identité CCIP/SFace).
    // Repli : images du bac Références (le backend prend le plus grand visage détecté par domaine).
    // Score déjà calibré 0..1 côté backend (0.5 = seuil officiel du moteur) → même échelle que le texte.
    runFaceSearch: async () => {
      const faceRefs = get().faceRefs;
      const refs: SearchRef[] = faceRefs.length
        ? faceRefs.map((x) => ({ path: x.path, bbox: x.bbox, domain: x.domain }))
        : get().refs.map((x) => ({ path: x.path, file_path: x.file_path, scene_index: x.scene_index }));
      if (refs.length === 0) {
        set({ searchError: i18n.t("search:store.faceSearchNeedsRef") });
        return;
      }
      const ticket = takeTicket();
      const head = refs.length === 1 ? i18n.t("search:store.queryFaceSingle") : i18n.t("search:store.queryFaceMulti", { count: refs.length });
      set({ searching: true, searchError: null, searchNotice: null, searchQuery: head, resultView: "flat", clusters: [], dedupGroups: [], faceMode: true, faceChar: null });
      try {
        const r = await nr.faceSearch({ refs, topK: SEARCH_TOP_K, minScore: 0, filePaths: searchScopePaths(get()) });
        if (!isCurrent(ticket)) return;
        set({ searching: false, searchHits: r.hits ?? [], searchError: r.error ?? null });
      } catch (e) {
        if (!isCurrent(ticket)) return;
        set({ searching: false, searchHits: [], searchError: i18n.t("search:store.faceSearchUnavailableRestart", { error: errorText(e) }) });
      }
    },
    // Indexe les visages d'une liste de clips (réutilise les plans déjà détectés). Barre + annulation
    // INDÉPENDANTES de l'indexation des plans → les deux peuvent tourner en même temps (faceBusy,
    // faceCancel, progression filtrée sur kind==='face').
    // Arrêt IMMÉDIAT : le flag stoppe la boucle, l'appel core tue les jobs en vol (sinon il fallait
    // attendre la fin du clip courant — plusieurs minutes, bouton perçu comme mort).
    cancelIndexing: () => { set({ indexCancel: true }); void nr.cancelIndexJobs(); },
    cancelFaceIndexing: () => { set({ faceCancel: true }); void nr.cancelIndexJobs(); },
    indexFaces: async (paths, force = false) => {
      if (!paths.length) return true;
      // Tâche lourde → propose de fermer le logiciel de montage (libérer RAM/GPU).
      get().offerCloseForRam();
      const total = paths.length;
      let failed = 0; let lastErr = "";
      let stopped = false;
      set({ searchError: null, faceCancel: false });
      // MÊME modèle de découpe que l'index de plans → le scene_index des visages désigne le même
      // plan que l'index texte (filtre @perso fiable, cf. cmd_face_index cut_model côté python).
      const cutModel = get().searchCutModel;

      const conc = await resolveConcurrency(get().indexConcurrency, total);

      // Progression GLOBALE du lot (monotone) : le core envoie un pct DANS le clip courant → on le
      // combine avec les clips déjà faits, sinon la barre affiche 0→95 puis retour à 0 à chaque
      // clip. En parallèle elle est pilotée par bump() (agrégat clips) : à N daemons le pct
      // par-clip est ambigu.
      const track = createSmoothProgress((pct) => scheduleFaceProg({ pct }));
      // The main bar follows ONE file, as for shots: one episode of a season is a few percent of
      // the batch, so a batch-only bar crept by a point a minute and read as stuck for an hour.
      const fileBar = () => createSmoothProgress((filePct) => {
        const b = get().faceBusy;
        if (b && b.filePct !== filePct) set({ faceBusy: { ...b, filePct } });
      });
      let fileTrack = fileBar();
      const off = conc <= 1
        ? nr.onSearchProgress((p) => {
            if (p.kind !== "face") return;
            const b = get().faceBusy;
            if (!b) return;
            if (p.phase) scheduleFaceProg({ pct: null, phase: p.phase });
            track.to(batchProgress(b.done, b.total, p.pct), batchCeiling(b.done, b.total));
            if (p.pct != null) fileTrack.to(Math.min(99, (p.pct / 95) * 100));
          })
        : () => {};
      let offLive = () => {};   // per-clip progress of a parallel run, set below
      // Keepalive : le chargement des modèles (1er clip, ~20-30 s) n'émet aucune progression →
      // sans ça l'UI afficherait « Bloqué ». On rafraîchit l'horodatage tant qu'un clip est en cours.
      const keepalive = setInterval(() => { const b = get().faceBusy; if (b) set({ faceBusy: { ...b, ts: Date.now() } }); }, 3000);

      try {
        if (conc <= 1) {
          // Séquentiel : pct = progression GLOBALE (clips faits + fraction du clip courant).
          for (let i = 0; i < total; i++) {
            if (get().faceCancel) { stopped = true; break; }
            track.to(batchProgress(i, total, 0), batchCeiling(i, total));
            fileTrack.stop();
            fileTrack = fileBar();
            set({ faceBusy: { file: basename(paths[i]), pct: track.value(), done: i, total, phase: "", ts: Date.now(), filePct: 0 } });
            const r = await withDaemonRetry(() => nr.faceIndex(paths[i], force, cutModel, detectionOptionsFor(cutModel, get().detectionOptions)), () => get().faceCancel);
            if (isCanceled(r)) { stopped = true; break; }
            if (r.error) { failed++; lastErr = r.error; }
          }
        } else {
          // PARALLÈLE : `conc` workers → le core spawne un daemon face par job (borné VRAM par
          // l'ordonnanceur). Progression AGRÉGÉE (done/total + nb en cours) : le pct par clip n'a
          // pas de sens à N daemons. Chaque worker garde ses moteurs chauds sur ses clips.
          let cursor = 0, done = 0, running = 0;
          // Progress of each clip in flight, as for shots: without it the bar only moved when a
          // whole rush finished, and stood still for minutes in Auto mode (several rushes at once).
          const live = new Map<string, number>();
          const liveSum = () => { let s = 0; for (const v of live.values()) s += Math.max(0, Math.min(1, v / 95)); return s; };
          const aim = () => track.to(Math.round(((done + liveSum()) / total) * 100), batchCeiling(done, total, running));
          // Main bar = the oldest clip in flight (Map keeps insertion order), restarted when it ends.
          let followed: string | undefined;
          const follow = () => {
            const oldest = live.keys().next().value;
            if (oldest !== followed) { followed = oldest; fileTrack.stop(); fileTrack = fileBar(); }
            if (oldest != null) fileTrack.to(Math.min(99, ((live.get(oldest) ?? 0) / 95) * 100));
          };
          const bump = () => {
            aim();
            const prev = get().faceBusy;
            set({ faceBusy: {
              file: i18n.t("search:store.parallelRunning", { running, conc }),
              pct: track.value(), done, total, phase: "embed", ts: Date.now(),
              filePct: prev?.filePct ?? 0,
            } });
            follow();
          };
          bump();
          offLive = nr.onSearchProgress((p) => {
            if (p.kind !== "face" || !p.file || p.pct == null || !live.has(p.file)) return;
            live.set(p.file, Math.max(live.get(p.file) ?? 0, p.pct));
            aim();
            follow();
          });
          const worker = async () => {
            for (;;) {
              if (get().faceCancel) { stopped = true; return; }
              const i = cursor++;
              if (i >= total) return;
              running++; live.set(paths[i], 0); bump();
              try {
                const r = await withDaemonRetry(() => nr.faceIndex(paths[i], force, cutModel, detectionOptionsFor(cutModel, get().detectionOptions)), () => get().faceCancel);
                if (isCanceled(r)) { stopped = true; running--; return; }
                if (r.error) { failed++; lastErr = r.error; }
              } catch (e) { failed++; lastErr = errorText(e); }
              live.delete(paths[i]);
              running--; done++; bump();
            }
          };
          await Promise.all(Array.from({ length: conc }, () => worker()));
        }
      } finally {
        clearInterval(keepalive);
        off();
        offLive();
        track.stop();
        fileTrack.stop();
        set({ faceBusy: null, faceCancel: false });
      }
      if (stopped) set({ searchError: i18n.t("search:store.faceIndexingStopped") });
      else if (failed) set({ searchError: i18n.t("search:store.faceIndexingFailed", { failed, total, error: lastErr }) });
      return !stopped;
    },
    // Duplicates and groups work on the shots the flat view SHOWS (above the relevance threshold):
    // grouping the whole top-k brought back shots the slider had hidden. They refine the results
    // instead of replacing them, so a failure is a notice over the flat view, never an error card
    // in place of every result.
    runDedup: async (scope) => {
      await analyzeResults("dedup", scope);
    },
    runCluster: async (scope) => {
      await analyzeResults("clusters", scope);
    },
    // Indexe une liste de clips (1 frame/plan → embedding SigLIP 2, cache SQLite, incrémental).
    // Progression réelle par clip via onSearchProgress (canal search:progress).
    indexClips: async (paths, force = false, frames = DEFAULT_FRAMES) => {
      if (!paths.length) return true;
      const total = paths.length;
      let failed = 0;
      let lastErr = "";   // remonte la vraie erreur du daemon (sinon avalée)
      let stopped = false;
      set({ searchError: null, indexCancel: false });
      // Indexation = tâche GPU lourde → propose de fermer le logiciel de montage pour libérer la VRAM.
      get().offerCloseForRam();
      const chosenModel = get().searchCutModel;   // modèle de découpe choisi dans les paramètres
      // Two stages: every rush is first indexed on its instant keyframe cut (searchable within
      // seconds), then re-indexed on the model's cut. The second pass reuses the frames the first one
      // analysed (python/nrsearch/framecache.py) and only decodes the shots none of them covers.
      const twoStage = get().searchTwoStage && !force && chosenModel !== "keyframes";
      const passes: { model: DetectModel; label: string | null }[] = twoStage
        ? [{ model: "keyframes", label: i18n.t("search:indexProgress.passFast") },
           { model: chosenModel, label: i18n.t("search:indexProgress.passRefine") }]
        : [{ model: chosenModel, label: null }];
      for (const pass of passes) {
      if (stopped) break;
      const cutModel = pass.model;
      // The fast pass is followed by the refined one: motion tags and thumbnails keyed on its cut
      // would be thrown away as soon as the boundaries move, so they wait for the refined pass.
      const fastPass = twoStage && pass !== passes[passes.length - 1];
      const named = (file: string) => (pass.label ? `${pass.label} · ${file}` : file);

      const conc = await resolveConcurrency(get().indexConcurrency, total);

      if (conc <= 1) {
        // Séquentiel : le core rend un pct DANS le clip courant (0..95) — l'afficher tel quel
        // faisait retomber la barre à 0 à chaque fichier. On le convertit en progression GLOBALE du
        // lot, lissée : le chargement du modèle (~20-30 s au 1er clip) n'émet rien.
        const track = createSmoothProgress((pct) => scheduleProg({ pct }));
        // Same smoothing for the current file, on its own 0..100 scale, restarted at each file.
        const fileBar = () => createSmoothProgress((filePct) => {
          const b = get().indexBusy;
          if (b && b.filePct !== filePct) set({ indexBusy: { ...b, filePct } });
        });
        let fileTrack = fileBar();
        const off = nr.onSearchProgress((p) => {
          if (p.kind === "face" || p.kind === "label") return;
          const b = get().indexBusy;
          if (!b) return;
          if (p.phase) scheduleProg({ pct: null, phase: p.phase });
          track.to(batchProgress(b.done, b.total, p.pct), batchCeiling(b.done, b.total));
          if (p.pct != null) fileTrack.to(Math.min(99, (p.pct / 95) * 100));
        });
        try {
          for (let i = 0; i < total; i++) {
            if (get().indexCancel) { stopped = true; break; }   // arrêt demandé → on s'arrête au clip suivant
            track.to(batchProgress(i, total, 0), batchCeiling(i, total));
            fileTrack.stop();
            fileTrack = fileBar();
            set({ indexBusy: { file: named(basename(paths[i])), pct: track.value(), done: i, total, phase: "", ts: Date.now(), filePct: 0 } });
            const r = await withDaemonRetry(() => nr.indexClip(paths[i], force, frames, cutModel, detectionOptionsFor(cutModel, get().detectionOptions), fastPass), () => get().indexCancel);   // force = seek précis + retraite tout ; frames = images par plan ; cutModel = découpe
            if (isCanceled(r)) { stopped = true; break; }
            if (r.error) { failed++; lastErr = r.error; }   // on saute le clip fautif, on continue le reste
            else if (!fastPass) void warmIndexedThumbs(paths[i]);
          }
        } finally {
          off();
          track.stop();
          fileTrack.stop();
          set({ indexBusy: null, indexCancel: false });
        }
      } else {
        // PARALLÈLE : pool de `conc` workers (le core spawne un daemon SigLIP par job, borné VRAM).
        // Progression AGRÉGÉE (done/total + nb en cours) : le pct par plan n'a pas de sens à N daemons.
        let cursor = 0, done = 0, running = 0;
        // Progress of each clip in flight (core pct, keyed by path): without it the bar only moved
        // when a whole clip finished — tens of minutes on a feature film, read as a frozen bar.
        const live = new Map<string, number>();
        const liveSum = () => { let s = 0; for (const v of live.values()) s += Math.max(0, Math.min(1, v / 95)); return s; };
        // Lissée sur la FENÊTRE en vol : `done` ne bouge qu'à la fin d'un clip, donc à N workers la
        // barre serait immobile pendant des minutes puis sauterait de N crans d'un coup.
        const track = createSmoothProgress((pct) => scheduleProg({ pct }));
        const bump = () => {
          track.to(Math.round(((done + liveSum()) / total) * 100), batchCeiling(done, total, running));
          set({ indexBusy: {
            file: named(i18n.t("search:store.parallelRunning", { running, conc })),
            pct: track.value(), done, total, phase: "embed", ts: Date.now(),
          } });
        };
        bump();
        const offLive = nr.onSearchProgress((p) => {
          if (p.kind === "face" || p.kind === "label") return;
          if (!p.file || p.pct == null) return;
          if (!live.has(p.file)) return;
          live.set(p.file, Math.max(live.get(p.file) ?? 0, p.pct));
          track.to(Math.round(((done + liveSum()) / total) * 100), batchCeiling(done, total, running));
        });
        // Keepalive : un clip prend des minutes → sans ça l'UI croit l'indexation « bloquée » (>12 s).
        const keepalive = setInterval(() => { const b = get().indexBusy; if (b) set({ indexBusy: { ...b, ts: Date.now() } }); }, 3000);
        const worker = async () => {
          for (;;) {
            if (get().indexCancel) { stopped = true; return; }
            const i = cursor++;
            if (i >= total) return;
            running++; live.set(paths[i], 0); bump();
            try {
              const r = await withDaemonRetry(() => nr.indexClip(paths[i], force, frames, cutModel, detectionOptionsFor(cutModel, get().detectionOptions), fastPass), () => get().indexCancel);
              if (isCanceled(r)) { stopped = true; running--; return; }
              if (r.error) { failed++; lastErr = r.error; }
              else if (!fastPass) void warmIndexedThumbs(paths[i]);
            } catch (e) { failed++; lastErr = errorText(e); }
            live.delete(paths[i]);
            running--; done++; bump();
          }
        };
        try {
          await Promise.all(Array.from({ length: conc }, () => worker()));
        } finally {
          offLive();
          clearInterval(keepalive);
          track.stop();
          set({ indexBusy: null, indexCancel: false });
        }
      }
      // The fast pass is a complete index on its own: say so, then refine. Failures are counted on
      // the final pass only — the same clip failing twice is one failure.
      if (pass !== passes[passes.length - 1]) {
        if (!stopped) void get().refreshSearchStatus();
        failed = 0;
      }
      }

      // Absorbe ici le cold-start du modèle et la reconstruction de l'index RAM : une fois la
      // tâche annoncée terminée, la première recherche utilisateur est réellement prête.
      if (!stopped && failed < total) {
        set({ indexBusy: {
          file: i18n.t("search:indexProgress.readyingSearch"), pct: 99,
          done: Math.max(0, total - 1), total, phase: "prep", ts: Date.now(),
        } });
        // Cette étape ne rend aucun compte : sans battement, son horodatage vieillit sur place et
        // l'écran finit par annoncer « Bloqué » alors que le modèle charge normalement.
        const beat = setInterval(() => { const b = get().indexBusy; if (b) set({ indexBusy: { ...b, ts: Date.now() } }); }, 3000);
        try { await nr.warmSearchIndex(); } catch { /* la recherche conserve son chargement lazy */ }
        finally { clearInterval(beat); }
        set({ indexBusy: null, indexCancel: false });
      }

      await get().refreshSearchStatus();
      if (stopped) set({ searchError: i18n.t("search:store.indexingStopped", { count: total }) });
      else if (failed) set({ searchError: i18n.t("search:store.indexingFailed", { failed, total, error: lastErr }) });
      return !stopped;
    },
    indexShotsThenFaces: async (paths, force = false, frames = DEFAULT_FRAMES) => {
      if (!paths.length) return;
      set({ facesQueued: paths.length });
      let shotsDone = false;
      try { shotsDone = await get().indexClips(paths, force, frames); }
      finally { set({ facesQueued: 0 }); }
      // Stopping the shots stops the whole chain: the user pressed Stop on what was running.
      if (shotsDone) await get().indexFaces(paths, force);
    },
    // Ajoute les plans directement à la timeline OUVERTE dans Resolve (mode 'append', frame-accurate).
    // Le hit porte déjà les bornes en frames source (start_frame/end_frame inclusifs) + src_frames →
    // même chemin que la grille derush (buildTimeline). Réutilise le toast tlBusy/tlNotice.
    sendHitsToTimeline: async (hits) => {
      if (!hits.length) return;
      set({ tlNotice: null });
      let ok = 0, fail = 0, lastErr = "";
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        set({ tlBusy: { phase: i18n.t("search:store.addingToTimeline", { i: i + 1, total: hits.length }), pct: Math.round((i / hits.length) * 100) } });
        const name = `${basename(h.file_path).replace(/\.[^.]+$/, "")} — recherche`;
        const r = await hostBuildTimeline(get().activeHost, {
          name, input: h.file_path, srcFrames: h.src_frames, mode: "append", fps: h.fps ?? undefined,
          segments: [{ in: h.start_sec, out: h.end_sec, inFrame: h.start_frame, outFrame: h.end_frame }],
        });
        r.ok ? ok++ : (fail++, lastErr = r.error || "");
      }
      set({
        tlBusy: null,
        tlNotice: fail
          ? { kind: "warn", text: lastErr ? i18n.t("search:store.timelineAddPartial", { ok, fail, error: lastErr }) : i18n.t("search:store.timelineAddFailed", { ok, fail }) }
          : { kind: "ok", text: i18n.t("search:store.timelineAddOk", { count: ok }) },
      });
    },
  };
};
