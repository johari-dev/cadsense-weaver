import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { Button } from "../components/ui/button";
import { chunkLoadState, isChunkLoadError } from "../lib/chunkReloadGuard";
import { loadCadPanel, loadedCadPanel } from "./store/cadPanelModule";

const LazyCadPanel = lazy(loadCadPanel);

const panelNow = () => loadedCadPanel() ?? LazyCadPanel;

/** The CAD panel as one tab of the app: loaded when it is first needed, and alone when it crashes. */
export function CadTab(props: { readonly threadRef: ScopedThreadRef; readonly visible: boolean }) {
  // Kept until a retry: switching from the lazy one to the loaded one would mount the panel again.
  const [Panel, setPanel] = useState(panelNow);
  const [attempt, setAttempt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const retry = () => {
    setPanel(panelNow);
    setAttempt(attempt + 1);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the pressed button is gone, and the keyboard goes on in the new panel, or on the button of the next crash
  useEffect(() => {
    if (attempt === 0) return;
    const next = root.current?.querySelector<HTMLElement>("section[tabindex], button");
    next?.focus({ preventScroll: true });
  }, [attempt]);
  const renderCrash = (error: unknown) => <Crashed error={error} onRetry={retry} />;
  return (
    // Around everything, because the keyboard waits for a tab that is still empty.
    <Suspense fallback={null}>
      <div ref={root} className="flex h-full min-h-0 min-w-0 flex-1">
        <RenderErrorBoundary
          // What broke may be about one thread only.
          resetKeys={[scopedThreadKey(props.threadRef), attempt]}
          fallback={renderCrash}
        >
          <Panel {...props} />
        </RenderErrorBoundary>
      </div>
    </Suspense>
  );
}

function Crashed(props: { readonly error: unknown; readonly onRetry: () => void }) {
  // The app is about to load again by itself, because an update replaced its files.
  if (chunkLoadState.reloadScheduled) return null;
  return (
    <section className="flex h-full flex-1 flex-col items-center justify-center gap-3.5 overflow-y-auto p-5 text-center text-xs scrollbar-gutter-both">
      <div role="alert" className="max-w-82">
        <h2 className="text-sm font-medium">
          <T>The CAD panel stopped working</T>
        </h2>
        <p className="text-muted-foreground">
          <T>Your draft is safe, and the chat goes on as before.</T>
        </p>
      </div>
      {loadedCadPanel() === null || isChunkLoadError(props.error) ? (
        // Browsers do not ask again for a file that was missing or broken once.
        <Button size="xs" variant="outline" onClick={() => window.location.reload()}>
          <T>Reload app</T>
        </Button>
      ) : (
        <Button size="xs" variant="outline" onClick={props.onRetry}>
          <T>Try again</T>
        </Button>
      )}
    </section>
  );
}
