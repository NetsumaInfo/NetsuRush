import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { type Clip } from "@/lib/bridge";
import { useApp } from "@/store";
import { searchScopePaths, INDEX_CONCURRENCY_CHOICES, type IndexConcurrency } from "@/store/search";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { isMedia } from "@/components/search/searchHelpers";
import { binLabel } from "@/components/rushes/libraryShared";
import { cn } from "@/lib/utils";

const normPath = (p: string) => p.replace(/\//g, "\\").toLowerCase();

// Rushes the index pickers offer: the Media Pool plus the library, restricted to the search scope
// (the current project by default). The library keeps rushes imported for every past project, and
// listing them all here mixed old projects into the one being edited.
export function scopedMedia(): Clip[] {
  const state = useApp.getState();
  const scope = searchScopePaths(state);
  const allowed = scope ? new Set(scope.map(normPath)) : null;
  const seen = new Set<string>();
  return [...state.clips, ...state.localClips].filter((c) => {
    if (!c.path || !isMedia(c.path)) return false;
    const key = normPath(c.path);
    if (seen.has(key) || (allowed && !allowed.has(key))) return false;
    seen.add(key);
    return true;
  });
}

// Stable key of the scope, for effects that must reload the list when the user changes projects.
export function useScopeKey(): string {
  return useApp((s) => (s.searchScope === "all" ? "*" : `${s.scopePaths.length}:${s.scopePaths[0] ?? ""}:${s.clips.length}`));
}

export function PickRow({ clip, checked, onToggle, dim, status }: {
  clip: Clip;
  checked: boolean;
  onToggle: () => void;
  dim?: boolean;
  status?: ReactNode;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-1.5 text-sm transition-colors",
        checked ? "bg-accent" : "hover:bg-accent/50",
        dim && !checked && "text-muted-foreground",
      )}
    >
      <Checkbox checked={checked} onCheckedChange={onToggle} />
      <span className="min-w-0 flex-1 truncate">{clip.name}</span>
      {clip.bin && <span className="hidden shrink-0 text-[11px] text-muted-foreground sm:inline">{binLabel(clip.bin)}</span>}
      {status}
    </label>
  );
}

// How many rushes run at once. Auto asks the core how many models free VRAM holds, never above 3.
export function ConcurrencyControl() {
  const { t } = useTranslation("search");
  const value = useApp((s) => s.indexConcurrency);
  const setValue = useApp((s) => s.setIndexConcurrency);
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex items-center gap-1.5" />}>
        <span className="text-[11px] text-muted-foreground">{t("concurrency.label")}</span>
        <ToggleGroup value={[String(value)]} spacing={0} variant="outline" size="sm"
          onValueChange={(v) => {
            const raw = v[0];
            if (!raw) return;
            const next = (raw === "auto" ? "auto" : Number(raw)) as IndexConcurrency;
            setValue(next);
          }}>
          {INDEX_CONCURRENCY_CHOICES.map((c) => (
            <ToggleGroupItem key={String(c)} value={String(c)}
              className="px-2.5 text-xs text-muted-foreground aria-pressed:bg-foreground/10 aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:hover:bg-foreground/10">
              {c === "auto" ? t("concurrency.auto") : c}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </TooltipTrigger>
      <TooltipContent className="max-w-64">{t("concurrency.hint")}</TooltipContent>
    </Tooltip>
  );
}

// Shown at once while a picker reads the Media Pool and the index state: the click must answer.
export function PickLoading({ title }: { title: string }) {
  const { t } = useTranslation("common");
  return (
    <Card className="block overflow-hidden p-0">
      <div className="border-b border-border px-3 py-2 text-sm font-medium">{title}</div>
      <div className="p-6 text-center text-xs text-muted-foreground">{t("status.loading")}</div>
    </Card>
  );
}

// Header of both pickers: title and the three quick selections.
export function PickHeader({ title, nTodo, onTodo, onAll, onNone }: {
  title: string; nTodo: number; onTodo: () => void; onAll: () => void; onNone: () => void;
}) {
  const { t } = useTranslation("search");
  const btn = "text-muted-foreground hover:text-foreground";
  return (
    <div className="flex items-center gap-2 border-b border-border px-3 py-2">
      <span className="text-sm font-medium">{title}</span>
      <div className="flex-1" />
      <Button variant="ghost" size="xs" className={btn} disabled={!nTodo} onClick={onTodo}>
        {t("indexPicker.todo")}{nTodo ? ` (${nTodo})` : ""}
      </Button>
      <Button variant="ghost" size="xs" className={btn} onClick={onAll}>{t("indexPicker.all")}</Button>
      <Button variant="ghost" size="xs" className={btn} onClick={onNone}>{t("indexPicker.deselect")}</Button>
    </div>
  );
}
