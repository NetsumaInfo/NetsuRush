// Navigateur de timelines façon Media Pool (PARTAGÉ par la page « Timeline » et Timeline Live) :
// dossiers (bins) repliables imbriqués + grille de vignettes compactes, comme le Media Pool de Resolve.
// Deux modes : `onOpen` (clic ouvre) OU `selected`+`onToggle` (multi-sélection à cases).
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useTranslation } from "react-i18next";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { Badge } from "@/components/ui/badge";
import { cn, thumbTime, uiLocale } from "@/lib/utils";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { type ToggleMods } from "@/components/collections/gridSelection";
import { LazyThumb } from "./LazyThumb";
import { warmGenerateThumbs, warmResolveThumbs } from "@/lib/thumbCache";

type TLItem = { name: string; current: boolean };
type Thumb = { path: string; in: number };
type TLNode = { path: string; name: string; children: TLNode[]; items: TLItem[] };

function countAll(n: TLNode): number { return n.items.length + n.children.reduce((s, c) => s + countAll(c), 0); }

export function TimelineFolders({
  timelines, bins, thumbs, sortDir = "az", onOpen, selected, onToggle, onRange, busy,
}: {
  timelines: TLItem[];
  bins: Map<string, string>;
  thumbs: Map<string, Thumb>;
  sortDir?: "az" | "za";
  onOpen?: (name: string) => void;
  selected?: Set<string>;
  // `mods`: Ctrl/Cmd+click toggles like a plain click; Shift+click with `onRange` set hands the
  // timelines between the anchor and the click to `onRange` instead (without it, Shift acts as a click).
  onToggle?: (name: string, mods?: ToggleMods) => void;
  // Names of the timelines to ADD to the selection for a Shift+click range, in the order shown.
  onRange?: (names: string[]) => void;
  busy?: boolean;
}) {
  const { t: tr } = useTranslation("derush");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggleFolder = (p: string) => setCollapsed((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; });
  const cmp = (a: string, b: string) => sortDir === "az"
    ? a.localeCompare(b, uiLocale(), { numeric: true })
    : b.localeCompare(a, uiLocale(), { numeric: true });

  const tree = useMemo(() => {
    const root: TLNode = { path: "", name: "", children: [], items: [] };
    const child = (node: TLNode, seg: string, full: string) => {
      let c = node.children.find((x) => x.name === seg);
      if (!c) { c = { path: full, name: seg, children: [], items: [] }; node.children.push(c); }
      return c;
    };
    for (const t of timelines) {
      const parts = (bins.get(t.name) ?? "").split("/").filter(Boolean);
      let node = root, acc = "";
      for (const seg of parts) { acc = acc ? `${acc}/${seg}` : seg; node = child(node, seg, acc); }
      node.items.push(t);
    }
    return root;
  }, [timelines, bins]);

  // Display order (folders first, then each folder's own timelines; collapsed folders are skipped),
  // the order a Shift+click range follows. Last click without Shift = the anchor.
  const anchorRef = useRef<string | null>(null);
  const shownOrder = useMemo(() => {
    const out: string[] = [];
    const walk = (node: TLNode) => {
      if (node.path !== "" && collapsed.has(node.path)) return;
      for (const c of [...node.children].sort((a, b) => cmp(a.name, b.name))) walk(c);
      for (const it of [...node.items].sort((a, b) => cmp(a.name, b.name))) out.push(it.name);
    };
    walk(tree);
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tree, collapsed, sortDir]);
  const pick = (name: string, e: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    if (!onToggle) { onOpen?.(name); return; }
    const from = anchorRef.current ? shownOrder.indexOf(anchorRef.current) : -1;
    const to = shownOrder.indexOf(name);
    if (e.shiftKey && onRange && from >= 0 && to >= 0) {
      onRange(shownOrder.slice(Math.min(from, to), Math.max(from, to) + 1));
      return;
    }
    anchorRef.current = name;
    onToggle(name, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey });
  };

  useEffect(() => {
    const items = [...thumbs.values()].map((thumb) => ({ path: thumb.path, time: thumbTime(thumb.in) }));
    if (!items.length) return;
    void warmResolveThumbs(items);
    warmGenerateThumbs(items);
  }, [thumbs]);

  const card = (t: TLItem) => {
    const on = !!selected?.has(t.name);
    const thumb = thumbs.get(t.name);
    return (
      <ContextMenu key={t.name}>
        <ContextMenuTrigger render={
          <Button variant="ghost"
            type="button"
            disabled={busy}
            aria-pressed={onToggle ? on : undefined}
            onClick={(e) => pick(t.name, e)}
            className={cn("h-auto justify-start whitespace-normal text-left font-normal border-0 p-0 gap-0 rounded-none hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0", 
              "group relative flex flex-col overflow-hidden rounded-lg border text-left transition-all disabled:opacity-60",
              on ? "border-primary ring-1 ring-primary" : "border-border hover:border-primary/50 hover:-translate-y-0.5",
            )} />
        }>
          <LazyThumb path={thumb?.path} at={thumb ? thumb.in : 0} className="aspect-video w-full" />
          {onToggle && (
            <span className={cn(
              "absolute right-1.5 top-1.5 flex size-5 items-center justify-center rounded-full border transition-colors",
              on ? "border-primary bg-primary text-primary-foreground" : "border-white/40 bg-black/40 text-transparent",
            )}>
              <NetsuIcon name="check" className="size-3" />
            </span>
          )}
          {t.current && <Badge variant="secondary" className="absolute left-1.5 top-1.5 text-[9px]">{tr("timelineFolders.open")}</Badge>}
          <div className="min-w-0 bg-card px-2 py-1.5">
            <div className="truncate text-xs font-medium">{t.name}</div>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-44">
          {onOpen && <ContextMenuItem onClick={() => onOpen(t.name)}><NetsuIcon name="film-slate" /> {tr("timelineFolders.openTimeline")}</ContextMenuItem>}
          {onToggle && (
            <ContextMenuItem onClick={() => onToggle(t.name)}>
              <NetsuIcon name="cut-select" on={on} /> {on ? tr("shared.deselect") : tr("shared.select")}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  const grid = (items: TLItem[]) => (
    <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {[...items].sort((a, b) => cmp(a.name, b.name)).map(card)}
    </div>
  );

  // Rendu récursif d'un dossier (en-tête repliable indenté + sous-dossiers + vignettes de ce dossier).
  const renderNode = (node: TLNode, depth: number) => {
    const isRoot = node.path === "";
    const isCol = collapsed.has(node.path);
    const kids = [...node.children].sort((a, b) => cmp(a.name, b.name));
    return (
      <div key={node.path || "__root__"}>
        {!isRoot && (
          <ContextMenu>
            <ContextMenuTrigger render={
              <Button variant="ghost" type="button" onClick={() => toggleFolder(node.path)}
                style={{ paddingLeft: (depth - 1) * 16 }}
                className="h-auto justify-start whitespace-normal text-left font-normal border-0 p-0 gap-0 rounded-none hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0 flex w-full items-center gap-1.5 rounded-md py-1.5 pr-2 text-sm text-foreground transition-colors hover:bg-accent/60" />
            }>
              <NetsuIcon name="chevron-toggle" on={!isCol} className="size-4 shrink-0 text-muted-foreground" />
              <NetsuIcon name="folder-open" className="size-4 shrink-0 text-muted-foreground" />
              <span className="truncate font-medium">{node.name}</span>
              <span className="text-xs text-muted-foreground">{countAll(node)}</span>
            </ContextMenuTrigger>
            <ContextMenuContent className="min-w-44">
              <ContextMenuItem onClick={() => toggleFolder(node.path)}>
                <NetsuIcon name="folder-open" /> {isCol ? tr("shared.expandFolder") : tr("shared.collapseFolder")}
              </ContextMenuItem>
            </ContextMenuContent>
          </ContextMenu>
        )}
        {!isCol && (
          <div className={isRoot ? "space-y-2.5" : "space-y-2.5 pt-1.5"}>
            {kids.map((c) => renderNode(c, depth + 1))}
            {node.items.length > 0 && (
              <div style={{ paddingLeft: isRoot ? 0 : depth * 16 }}>{grid(node.items)}</div>
            )}
          </div>
        )}
      </div>
    );
  };

  return renderNode(tree, 0);
}
