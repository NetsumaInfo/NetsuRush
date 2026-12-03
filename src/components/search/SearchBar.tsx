import { useTranslation } from "react-i18next";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { Spinner } from "@/components/ui/spinner";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MentionInput } from "@/components/search/MentionInput";
import { MotionFilterMenu } from "@/components/search/MotionFilterMenu";
import { cn } from "@/lib/utils";
import type { MentionChar } from "@/components/search/mentions";
import type { SearchScope } from "@/store/search";

type Props = {
  posQuery: string;
  setPosQuery: (v: string) => void;
  searching: boolean;
  canSearch: boolean;
  onSearch: () => void;
  onImage: () => void;
  onRefPicker: () => void;
  onCharacters: () => void;
  roster: MentionChar[];         // personnages proposés par le sélecteur @ (roster prêt)
  negativeOpen: boolean;         // ligne d'exclusion dépliée
  onToggleNegative: () => void;
  scope: SearchScope;
  scopeLabel: string;            // projet courant, « N projets » ou « Tous les rush »
  scopeLoading?: boolean;
  scopeOpen?: boolean;
  onOpenScope: () => void;
};

// Barre unique de l'onglet Recherche : requête (+ mentions @perso), entrées alternatives (image,
// rush, visage, personnages), exclusion repliable et portée. Hauteur FIXE — c'est elle qui reste
// collée en haut, donc elle ne doit jamais changer de taille pendant le défilement.
export function SearchBar({
  posQuery, setPosQuery, searching, canSearch, onSearch, onImage, onRefPicker, onCharacters,
  roster, negativeOpen, onToggleNegative, scope, scopeLabel, scopeLoading = false, scopeOpen = false, onOpenScope,
}: Props) {
  const { t } = useTranslation("search");
  const ghost = "text-muted-foreground hover:text-foreground";
  return (
    <div className="flex h-14 items-center gap-1">
      <MentionInput
        bare
        value={posQuery}
        onChange={setPosQuery}
        onSubmit={onSearch}
        roster={roster}
        placeholder={t("searchBar.placeholder")}
      />

      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("searchBar.excludeAria")}
          aria-pressed={negativeOpen} onClick={onToggleNegative}
          className={cn(ghost, negativeOpen && "bg-accent text-foreground")} />}>
          <NetsuIcon name="search-exclude" on={negativeOpen} className="size-4" />
        </TooltipTrigger>
        <TooltipContent>{t("searchBar.excludeTooltip")}</TooltipContent>
      </Tooltip>
      {/* Image de référence : depuis le disque ou depuis un plan de tes rushs, un seul bouton. */}
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger render={<span className="inline-flex" />}>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" className={ghost} aria-label={t("searchBar.searchByImageAria")} />}>
              <NetsuIcon name="search-add-ref" className="size-4" />
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>{t("searchBar.searchByImageAria")}</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end" className="min-w-52">
          <DropdownMenuItem onClick={onImage}>
            <NetsuIcon name="image-add" /> {t("searchBar.imageFromDisk")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onRefPicker}>
            <NetsuIcon name="scope-folder" /> {t("searchBar.imageFromRushes")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="icon-sm" className={ghost} aria-label={t("searchBar.peopleAria")} onClick={onCharacters} />}>
          <NetsuIcon name="scope-characters" className="size-4" />
        </TooltipTrigger>
        <TooltipContent className="max-w-64">{t("searchBar.peopleTooltip")}</TooltipContent>
      </Tooltip>
      <MotionFilterMenu />

      <span className="mx-1 h-5 w-px bg-border" aria-hidden />

      {/* Portée : seul élément textuel de la barre — c'est l'état qu'on doit lire d'un coup d'œil. */}
      <Tooltip>
        <TooltipTrigger render={<Button variant="ghost" size="sm" aria-label={t("projectScope.open")} onClick={onOpenScope}
          className={cn("max-w-48 text-muted-foreground hover:text-foreground", scopeOpen && "bg-accent text-foreground")} />}>
          {scopeLoading ? <Spinner className="size-3.5" />
            : scope === "all" ? <NetsuIcon name="scope-library" className="size-3.5" /> : <NetsuIcon name="scope-project" className="size-3.5" />}
          <span className="truncate">{scopeLabel}</span>
        </TooltipTrigger>
        <TooltipContent>{t("projectScope.openTooltip")}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger render={<Button size="icon-sm" aria-label={t("searchBar.searchAria")} disabled={!canSearch || searching} onClick={onSearch} />}>
          <NetsuIcon name="search-run" busy={searching} />
        </TooltipTrigger>
        <TooltipContent>{t("searchBar.searchTooltip")}</TooltipContent>
      </Tooltip>
    </div>
  );
}
