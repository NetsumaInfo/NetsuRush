// Barre d'onglets du Carnet (façon navigateur) — LOGÉE DANS LA BARRE DE TITRE (App.tsx) pour
// ne pas ajouter de bande. Groupe flèches ◀▶ (historique de l'onglet actif) à gauche, puis onglets
// (icône + titre), × au survol, clic-milieu ferme, glisser-déposer natif réordonne, clic droit =
// fermer / fermer les autres, débordement = scroll + menu « » », bouton + = nouvelle page.
// `data-no-drag` sur les contrôles → le clic ne déplace pas la fenêtre (l'espace vide, lui, drague).
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useApp } from "@/store";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ContextMenu, ContextMenuTrigger, ContextMenuContent, ContextMenuItem } from "@/components/ui/context-menu";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { renderPageIcon } from "./IconPicker";

export function NotebookTabs() {
  const { t: tr } = useTranslation("notebook");
  const { nbTabs, nbActiveTabId, nbPages, nbActivateTab, nbCloseTab, nbCloseOthers, nbReorderTabs, nbCreatePage, nbTabBack, nbTabFwd } = useApp(useShallow((s) => ({
    nbTabs: s.nbTabs,
    nbActiveTabId: s.nbActiveTabId,
    nbPages: s.nbPages,
    nbActivateTab: s.nbActivateTab,
    nbCloseTab: s.nbCloseTab,
    nbCloseOthers: s.nbCloseOthers,
    nbReorderTabs: s.nbReorderTabs,
    nbCreatePage: s.nbCreatePage,
    nbTabBack: s.nbTabBack,
    nbTabFwd: s.nbTabFwd,
  })));
  const [dragIdx, setDragIdx] = useState<number | null>(null);

  if (!nbTabs.length) return null;
  const titleOf = (pageId: string) => nbPages.find((p) => p.id === pageId)?.title || tr("panel.untitled");
  const iconOf = (pageId: string) => nbPages.find((p) => p.id === pageId)?.icon ?? null;
  const activeTab = nbTabs.find((t) => t.id === nbActiveTabId);
  const canBack = !!activeTab && activeTab.histIdx > 0;
  const canFwd = !!activeTab && activeTab.histIdx < activeTab.hist.length - 1;
  const navBtn = "flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30";

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-2">
      {/* Historique de l'onglet actif (◀ ▶) */}
      <div data-no-drag className="flex shrink-0 items-center gap-0.5">
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" type="button" onClick={() => void nbTabBack()} aria-label={tr("tabs.prev")} disabled={!canBack} className={cn("h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0", navBtn)}><NetsuIcon name="back" className="size-4" /></Button>} />
          <TooltipContent>{tr("tabs.prev")}</TooltipContent>
        </Tooltip>
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost" type="button" onClick={() => void nbTabFwd()} aria-label={tr("tabs.next")} disabled={!canFwd} className={cn("h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0", navBtn)}><NetsuIcon name="forward" className="size-4" /></Button>} />
          <TooltipContent>{tr("tabs.next")}</TooltipContent>
        </Tooltip>
      </div>

      <div className="nb-tabstrip flex min-w-0 items-center gap-1 overflow-x-auto">
        {nbTabs.map((t, i) => {
          const active = t.id === nbActiveTabId;
          return (
            <ContextMenu key={t.id}>
              <Tooltip>
                <TooltipTrigger render={
                  <ContextMenuTrigger
                    render={
                      <div
                        data-no-drag
                        draggable
                        onDragStart={(e) => { setDragIdx(i); e.dataTransfer.effectAllowed = "move"; }}
                        onDragOver={(e) => e.preventDefault()}
                        onDrop={(e) => { e.preventDefault(); if (dragIdx != null && dragIdx !== i) nbReorderTabs(dragIdx, i); setDragIdx(null); }}
                        onDragEnd={() => setDragIdx(null)}
                        onClick={() => void nbActivateTab(t.id)}
                        onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); nbCloseTab(t.id); } }}
                        className={`group relative flex h-7 max-w-48 min-w-0 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-xs transition-colors ${
                          active
                            ? "bg-[var(--color-surface-2)] text-foreground"
                            : "text-muted-foreground hover:bg-[color-mix(in_srgb,var(--color-surface-2)_60%,transparent)] hover:text-foreground"
                        }`}
                      >
                    <span className="flex size-4 shrink-0 items-center justify-center">
                      {iconOf(t.pageId) ? renderPageIcon(iconOf(t.pageId), "size-3.5", "text-sm") : <NetsuIcon name="file-text" className="size-3.5" />}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{titleOf(t.pageId)}</span>
                    <Tooltip>
                      <TooltipTrigger render={
                        <Button variant="ghost"
                          type="button"
                          onClick={(e) => { e.stopPropagation(); nbCloseTab(t.id); }}
                          aria-label={tr("tabs.closeTab")}
                          className={cn("h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0", `-mr-1 flex size-4 shrink-0 items-center justify-center rounded hover:bg-accent ${active ? "" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`)}
                        >
                          <NetsuIcon name="close" className="size-3" />
                        </Button>
                      } />
                      <TooltipContent>{tr("tabs.closeTab")}</TooltipContent>
                    </Tooltip>
                        {active && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-primary" />}
                      </div>
                    }
                  />
                } />
                <TooltipContent>{titleOf(t.pageId)}</TooltipContent>
              </Tooltip>
              <ContextMenuContent>
                <ContextMenuItem onClick={() => nbCloseTab(t.id)}>{tr("tabs.closeTab")}</ContextMenuItem>
                <ContextMenuItem onClick={() => nbCloseOthers(t.id)} disabled={nbTabs.length < 2}>{tr("tabs.closeOthers")}</ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          );
        })}
      </div>

      {nbTabs.length > 5 && (
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger render={
              <DropdownMenuTrigger render={
                <Button variant="ghost" type="button" data-no-drag aria-label={tr("tabs.all")} className="h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0 shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground">
                  <NetsuIcon name="chevrons-right" className="size-4" />
                </Button>
              } />
            } />
            <TooltipContent>{tr("tabs.all")}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent className="max-h-80 w-56 overflow-y-auto">
            {nbTabs.map((t) => (
              <DropdownMenuItem key={t.id} onClick={() => void nbActivateTab(t.id)} className={t.id === nbActiveTabId ? "font-medium" : ""}>
                <span className="flex size-4 shrink-0 items-center justify-center">
                  {iconOf(t.pageId) ? renderPageIcon(iconOf(t.pageId), "size-3.5", "text-sm") : <NetsuIcon name="file-text" className="size-3.5" />}
                </span>
                <span className="truncate">{titleOf(t.pageId)}</span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      <Tooltip>
        <TooltipTrigger render={
          <Button variant="ghost"
            type="button"
            data-no-drag
            aria-label={tr("tabs.newPage")}
            onClick={() => void nbCreatePage(null, { newTab: true })}
            className="h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0 shrink-0 rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <NetsuIcon name="add" className="size-4" />
          </Button>
        } />
        <TooltipContent>{tr("tabs.newPage")}</TooltipContent>
      </Tooltip>
    </div>
  );
}
