// A panel that failed to load: what failed, the cause, and a retry. Shown in place of the content so
// a failure never reads as "empty".
import { useTranslation } from "react-i18next";
import { NetsuIcon } from "@/components/ui/netsu-icon";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

export function LoadError({ title, cause, onRetry, className }: { title: string; cause?: string | null; onRetry: () => void; className?: string }) {
  const { t } = useTranslation("collections");
  return (
    <Card role="alert" className={"flex flex-col items-center gap-2 p-12 text-center text-sm text-muted-foreground " + (className ?? "")}>
      <NetsuIcon name="restart" className="size-8" />
      <span className="font-medium text-foreground">{title}</span>
      {cause && <span className="max-w-prose text-xs">{cause}</span>}
      <Button size="sm" variant="outline" onClick={onRetry}>{t("loadError.retry")}</Button>
    </Card>
  );
}
