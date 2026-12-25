import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { T } from "gt-react";
import { lazy, Suspense, useRef, useState } from "react";

import { RenderErrorBoundary } from "../components/RenderErrorBoundary";
import { Button } from "../components/ui/button";
import { chunkLoadState, isChunkLoadError } from "../lib/chunkReloadGuard";
import { loadCadPanel, loadedCadPanel } from "./store/cadPanelModule";

const LazyCadPanel = lazy(loadCadPanel);

/** The CAD panel as one tab of the app: loaded when it is first needed, and alone when it crashes. */
export function CadTab(props: { readonly threadRef: ScopedThreadRef; readonly visible: boolean }) {
  // Chosen once: switching from the lazy one to the loaded one would mount the panel again.
  const [Panel] = useState(() => loadedCadPanel() ?? LazyCadPanel);
  const [attempt, setAttempt] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  return (
    <div ref={root} tabIndex={-1} className="flex h-full min-h-0 min-w-0 flex-1 outline-none">
      <RenderErrorBoundary
        // What broke may be about one thread only.
        resetKeys={[scopedThreadKey(props.threadRef), attempt]}
        fallback={(error) => (
          <Crashed
            error={error}
            onRetry={() => {
              // The button goes away, and the keyboard has to go on from here.
              root.current?.focus({ preventScroll: true });
              setAttempt(attempt + 1);
            }}
          />
        )}
      >
        <Suspense fallback={null}>
          <Panel {...props} />
        </Suspense>
      </RenderErrorBoundary>
    </div>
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
      {isChunkLoadError(props.error) ? (
        // Browsers do not ask again for a file that was missing once.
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
