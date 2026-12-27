// Garde-fou de rendu : un composant qui jette pendant le render démonte tout l'arbre React 19
// → écran noir. Cette barrière affiche l'erreur à l'écran (au lieu du noir) pour diagnostiquer.
import { Button } from "@/components/ui/button";
import { ErrorReportButton } from "@/components/common/ErrorReportButton";
import { Component, type ReactNode, type ErrorInfo } from "react";
import i18n from "@/i18n";

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
  stack: string;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, stack: "" };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("[NetsuRush] render crash:", error, info.componentStack);
    this.setState({ stack: info.componentStack ?? "" });
  }

  render() {
    const { error, stack } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="flex h-screen flex-col gap-3 overflow-auto bg-background p-6 text-sm text-foreground">
        <h1 role="alert" className="text-base font-semibold text-destructive">{i18n.t("shell:errorBoundary.title")}</h1>
        <p className="max-w-prose text-muted-foreground">{i18n.t("shell:errorBoundary.body")}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost"
            type="button"
            onClick={() => location.reload()}
            className="h-auto gap-0 rounded-none px-0 py-0 text-[length:inherit] font-normal whitespace-normal hover:bg-transparent dark:hover:bg-transparent justify-start shrink select-auto active:not-aria-[haspopup]:translate-y-0 self-start rounded-md border border-border px-3 py-1.5 text-xs transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {i18n.t("shell:errorBoundary.reload")}
          </Button>
          <ErrorReportButton
            error={String(error.stack || error) + (stack ? `\n${stack}` : "")}
            subject="Plantage de l'affichage"
            module="app"
            moduleLabel="Affichage"
            category="crash"
          />
        </div>
        <details className="rounded-md bg-card p-3 text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">{i18n.t("shell:errorBoundary.details")}</summary>
          <pre className="mt-2 whitespace-pre-wrap">{String(error.stack || error)}</pre>
          {stack && <pre className="mt-2 whitespace-pre-wrap">{stack}</pre>}
        </details>
      </div>
    );
  }
}
