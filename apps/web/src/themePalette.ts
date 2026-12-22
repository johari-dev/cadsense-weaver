import {
  mixThemeRgbColors,
  parseThemeColor,
  solveOklchLightness,
  THEME_BLACK_FOREGROUND,
  THEME_WHITE_FOREGROUND,
  themeContrastRatio,
  themeOklchToRgb,
  themeRelativeLuminance,
  themeRgbToHexColor,
  type ThemeRgbColor,
} from "@t3tools/shared/themeColors";
import {
  APP_THEME_VARIABLES,
  DARK_THEME_COLORS,
  LIGHT_THEME_COLORS,
  type ThemeAppearance,
  type ThemeColorRole,
  type ThemeColors,
} from "@t3tools/shared/themePalettes";
import {
  CONTEXT_CHIP_ACCENTS,
  contextChipColorVariable,
  type ContextChipAccentKind,
} from "./lib/contextChipAccents";

export type { ThemeAppearance };

/** Marks the page while the dark palette is on; index.css maps its variables to the app's tokens. */
const DARK_THEME_ID = "graphite";

export function getThemeColors(appearance: ThemeAppearance): ThemeColors {
  return appearance === "dark" ? DARK_THEME_COLORS : LIGHT_THEME_COLORS;
}

const CONTEXT_CHIP_CONTRAST = 5;
const CONTEXT_CHIP_MESSAGE_VARIABLE = "--context-chip-message";
const CONTEXT_CHIP_INVALID_VARIABLE = "--context-chip-invalid";

function contextChipVariables(colors: ThemeColors): Readonly<Record<string, string>> {
  // CSS paints surfaces from their unrounded OKLCH, so measure them unrounded.
  const parsedCanvas = parseThemeColor(colors.canvas);
  const canvas = parsedCanvas ? themeOklchToRgb(parsedCanvas.color, false) : THEME_WHITE_FOREGROUND;
  const onCanvas = (value: string) => {
    const parsed = parseThemeColor(value);
    return parsed
      ? mixThemeRgbColors(canvas, themeOklchToRgb(parsed.color, false), parsed.alpha)
      : canvas;
  };
  const isDark = (color: ThemeRgbColor) => themeRelativeLuminance(color) < 0.179;
  const messageMatchesCanvas = isDark(onCanvas(colors.messageSurface)) === isDark(canvas);
  const surfaces = [canvas, onCanvas(colors.surface), onCanvas(colors.surfaceRaised)];
  if (messageMatchesCanvas) surfaces.push(onCanvas(colors.messageSurface));
  const contrastOnSurfaces = (color: ThemeRgbColor) =>
    Math.min(...surfaces.map((surface) => themeContrastRatio(color, surface)));
  const blackContrast = contrastOnSurfaces(THEME_BLACK_FOREGROUND);
  const whiteContrast = contrastOnSurfaces(THEME_WHITE_FOREGROUND);
  const direction = blackContrast >= whiteContrast ? "darker" : "lighter";
  const minContrast = Math.min(CONTEXT_CHIP_CONTRAST, Math.max(blackContrast, whiteContrast));
  const accents: Array<[string, string]> = [
    ...(Object.entries(CONTEXT_CHIP_ACCENTS) as Array<[ContextChipAccentKind, string]>).map(
      ([kind, accent]): [string, string] => [contextChipColorVariable(kind), accent],
    ),
    [CONTEXT_CHIP_INVALID_VARIABLE, colors.errorForeground],
  ];
  const variables: Record<string, string> = Object.fromEntries(
    accents.flatMap(([variable, accent]) => {
      const parsed = parseThemeColor(accent);
      if (!parsed) return [];
      const solved = solveOklchLightness(parsed.color, surfaces, minContrast, direction);
      return [[variable, themeRgbToHexColor(themeOklchToRgb(solved))]];
    }),
  );
  if (!messageMatchesCanvas) variables[CONTEXT_CHIP_MESSAGE_VARIABLE] = colors.messageForeground;
  return variables;
}

function applyContextChipVariables(root: HTMLElement, colors: ThemeColors): void {
  const variables = contextChipVariables(colors);
  root.style.removeProperty(CONTEXT_CHIP_MESSAGE_VARIABLE);
  root.style.removeProperty(CONTEXT_CHIP_INVALID_VARIABLE);
  for (const [variable, value] of Object.entries(variables)) {
    root.style.setProperty(variable, value);
  }
}

/** Light is painted by index.css alone; dark sets the palette's colors on the page. */
export function applyThemePalette(appearance: ThemeAppearance): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (!root?.style) return;

  if (appearance === "dark") {
    root.dataset.themeId = DARK_THEME_ID;
    for (const [role, value] of Object.entries(DARK_THEME_COLORS) as Array<
      [ThemeColorRole, string]
    >) {
      root.style.setProperty(APP_THEME_VARIABLES[role], value);
    }
    applyContextChipVariables(root, DARK_THEME_COLORS);
    return;
  }

  delete root.dataset.themeId;
  for (const variable of Object.values(APP_THEME_VARIABLES)) root.style.removeProperty(variable);
  // index.css paints the light bubble a step darker than the shared palette.
  applyContextChipVariables(root, { ...LIGHT_THEME_COLORS, messageSurface: "#ebebed" });
}
