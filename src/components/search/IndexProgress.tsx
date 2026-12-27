import { NetsuIcon } from "@/components/ui/netsu-icon";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Busy = { file: string; pct: number; done: number; total: number; phase: string; ts: number; filePct?: number };

// Silence after which a phase is declared stuck. The search daemon beats every 4 s while it really
// works (python/search.py `_start_heartbeat`), however slowly: silence means it stopped spending CPU.
// Detection, model loading and index preparation say nothing for tens of seconds on their own.
const STALL_MS: Record<string, number> = { embed: 30_000 };
const STALL_QUIET_MS = 120_000;

// Progression d'indexation : une ligne (ce qui se passe, quel fichier, où en est le lot, Arrêter)
// puis la barre du fichier en cours, et une fine barre du lot quand il y a plusieurs rushs.
// `next` names the pass queued behind this one (the faces after the shots), so the user knows it will follow.
export function IndexProgress({ busy, onCancel, canceling, kindLabel, next }: { busy: Busy; onCancel?: () => void; canceling?: boolean; kindLabel?: string; next?: string }) {
  const { t } = useTranslation("search");
  // Tic régulier → réévalue le blocage pendant l'indexation.
  const [, forceTick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => forceTick((n) => n + 1), 1500);
    return () => clearInterval(id);
  }, []);
  const stalled = Date.now() - busy.ts > (STALL_MS[busy.phase] ?? STALL_QUIET_MS);

  const phase = busy.phase === "detect" ? t("indexProgress.detecting")
    : busy.phase === "model" ? t("indexProgress.loadingModel")
    : busy.phase === "embed" ? t("indexProgress.indexing")
    : t("indexProgress.preparing");
  const label = kindLabel ? `${kindLabel} · ${phase}` : phase;

  return (
    <Card className="block space-y-2 p-3">
      <div className="flex items-center gap-3 text-xs">
        <span className={cn("shrink-0 font-medium", stalled ? "text-destructive" : "text-foreground")}>
          {stalled ? t("indexProgress.stalledShort") : label}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{busy.file}</span>
        {next && <span className="shrink-0 text-muted-foreground">{next}</span>}
        {busy.total > 1 && (
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {t("indexProgress.countOf", { n: Math.min(busy.done + 1, busy.total), total: busy.total })}
          </span>
        )}
        {onCancel && (
          <Button
            size="xs" variant="ghost"
            onClick={onCancel} disabled={canceling}
            className="shrink-0 text-muted-foreground hover:text-destructive"
          >
            <NetsuIcon name="search-stop-index" busy={canceling} className="size-3" />
            {canceling ? t("indexProgress.stopping") : t("indexProgress.stop")}
          </Button>
        )}
      </div>
      {/* Main bar = the file being worked on: one file of a long batch is a few percent of the
          batch, and a bar that barely moves for minutes reads as frozen. The batch follows below. */}
      <Progress
        value={busy.filePct ?? busy.pct}
        aria-label={busy.filePct != null ? t("indexProgress.fileAria", { file: busy.file }) : t("indexProgress.batchAria")}
        className={cn(stalled && "[&_[data-slot=progress-indicator]]:bg-destructive")}
      />
      {busy.filePct != null && busy.total > 1 && (
        <Progress
          value={busy.pct}
          aria-label={t("indexProgress.batchAria")}
          className="[&_[data-slot=progress-track]]:h-0.5 [&_[data-slot=progress-indicator]]:bg-muted-foreground/50"
        />
      )}
    </Card>
  );
}
