import { HTML_RENDER_DEFAULT_FONTS, htmlRenderTheme } from "@t3tools/shared/htmlRender";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { appearanceFontStack } from "../appearanceFonts";
import { environmentPresentations } from "../state/presentation";
import { previewEnvironment } from "../state/preview";
import { getThemeColors } from "../themePalette";
import { useClientSettings } from "./useSettings";
import { useTheme } from "./useTheme";

export function useHtmlRenderTheme() {
  const { resolvedTheme } = useTheme();
  const sans = useClientSettings((settings) => settings.fontFamilySans);
  const mono = useClientSettings((settings) => settings.fontFamilyCode);
  return htmlRenderTheme(getThemeColors(resolvedTheme), resolvedTheme, {
    sans: appearanceFontStack(sans, HTML_RENDER_DEFAULT_FONTS.sans),
    mono: appearanceFontStack(mono, HTML_RENDER_DEFAULT_FONTS.mono),
  });
}

const htmlPreviewThemeEnabledAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(
    (get) =>
      get(environmentPresentations.serverConfigsAtom).get(environmentId)?.environment.capabilities
        .htmlPreviewTheme === true,
  ).pipe(Atom.withLabel(`html-preview-theme:enabled:${environmentId}`)),
);

export function useThreadHtmlPreviewTheme(threadRef: ScopedThreadRef) {
  const theme = useHtmlRenderTheme();
  const enabled = useAtomValue(htmlPreviewThemeEnabledAtom(threadRef.environmentId));
  useAtomMount(previewEnvironment.htmlPreviewTheme(enabled ? threadRef : null, theme));
}
