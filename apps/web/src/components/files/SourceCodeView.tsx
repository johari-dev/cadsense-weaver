import { CodeView, type CodeViewProps, type ControlledCodeViewProps } from "@pierre/diffs/react";

import { DIFF_SURFACE_THEME_UNSAFE_CSS } from "~/lib/diffRendering";
import { DiffWorkerPoolProvider } from "../DiffWorkerPoolProvider";

const SOURCE_VIEW_UNSAFE_CSS = `${DIFF_SURFACE_THEME_UNSAFE_CSS}
/* Translucent find matches keep the syntax colours under them. */
:host {
  --diffs-bg-search-match-override: light-dark(#ff963288, #ff963266);
  --diffs-bg-search-match-current-override: color-mix(
    in lab,
    var(--diffs-modified-base) 45%,
    transparent
  );
  --diffs-fg-search-match-override: currentColor;
}
`;

type SourceCodeViewProps = Omit<ControlledCodeViewProps<unknown, undefined>, "options"> & {
  readonly options?: Omit<
    NonNullable<CodeViewProps<unknown, undefined>["options"]>,
    "unsafeCSS" | "itemMetrics" | "layout"
  >;
  readonly unsafeCSSExtra?: string;
};

/** Pierre's virtualized file viewer in the app's code colors. */
export function SourceCodeView({
  options,
  className,
  unsafeCSSExtra = "",
  ...props
}: SourceCodeViewProps) {
  return (
    <DiffWorkerPoolProvider>
      <CodeView
        {...props}
        className={`diff-render-surface [--code-background:var(--background)] outline-none ${className ?? ""}`}
        options={{
          ...options,
          unsafeCSS: `${SOURCE_VIEW_UNSAFE_CSS}\n${unsafeCSSExtra}`,
          itemMetrics: {
            // Zero both spacing and paddingTop; Pierre's fallback otherwise adds an 8px header gap.
            spacing: 0,
            paddingTop: 0,
            // Include Pierre's 8px --diffs-gap-fallback in metrics or the file loses a scrollable row.
            paddingBottom: 8,
          },
          layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
        }}
      />
    </DiffWorkerPoolProvider>
  );
}
