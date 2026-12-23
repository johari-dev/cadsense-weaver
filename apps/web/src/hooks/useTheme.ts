import type { DesktopBridge } from "@t3tools/contracts";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import { useSyncExternalStore } from "react";
import { applyThemePalette, type ThemeAppearance } from "../themePalette";

export type AppearanceMode = ThemeAppearance | "system";
type ThemeSnapshot = {
  readonly appearanceMode: AppearanceMode;
  readonly resolvedTheme: ThemeAppearance;
};

// index.html reads the same key and default before the app loads.
const APPEARANCE_MODE_STORAGE_KEY = "t3code:theme-appearance-mode";
export const DEFAULT_APPEARANCE_MODE: AppearanceMode = "dark";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";

const THEME_COLOR_META_NAME = "theme-color";
const DYNAMIC_THEME_COLOR_SELECTOR = `meta[name="${THEME_COLOR_META_NAME}"][data-dynamic-theme-color="true"]`;

function ensureThemeColorMetaTag(): HTMLMetaElement {
  let element = document.querySelector<HTMLMetaElement>(DYNAMIC_THEME_COLOR_SELECTOR);
  if (element) {
    return element;
  }

  element = document.createElement("meta");
  element.name = THEME_COLOR_META_NAME;
  element.setAttribute("data-dynamic-theme-color", "true");
  document.head.append(element);
  return element;
}

function normalizeThemeColor(value: string | null | undefined): string | null {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return null;
  }

  return value?.trim() ?? null;
}

function resolveBrowserChromeSurface(): HTMLElement {
  return (
    document.querySelector<HTMLElement>("main[data-slot='sidebar-inset']") ??
    document.querySelector<HTMLElement>("[data-slot='sidebar-inner']") ??
    document.body
  );
}

export function syncBrowserChromeTheme() {
  if (typeof document === "undefined" || typeof getComputedStyle === "undefined") return;
  const rootStyles = getComputedStyle(document.documentElement);
  const themeChromeColor = document.documentElement.dataset.themeId
    ? normalizeThemeColor(rootStyles.getPropertyValue("--app-chrome-background"))
    : null;
  const surfaceColor = normalizeThemeColor(
    getComputedStyle(resolveBrowserChromeSurface()).backgroundColor,
  );
  const fallbackColor = normalizeThemeColor(getComputedStyle(document.body).backgroundColor);
  const backgroundColor = themeChromeColor ?? surfaceColor ?? fallbackColor;
  if (!backgroundColor) return;

  document.documentElement.style.backgroundColor = backgroundColor;
  document.body.style.backgroundColor = backgroundColor;
  const themeColorMetas = document.querySelectorAll<HTMLMetaElement>(
    `meta[name="${THEME_COLOR_META_NAME}"]`,
  );
  if (themeColorMetas.length === 0) {
    ensureThemeColorMetaTag().setAttribute("content", backgroundColor);
    return;
  }
  for (const element of themeColorMetas) {
    element.setAttribute("content", backgroundColor);
  }
}

let listeners: Array<() => void> = [];
let lastSnapshot: ThemeSnapshot | null = null;
let lastAppliedTheme: ThemeSnapshot | null = null;
let lastDesktopTheme: AppearanceMode | null = null;

function emitChange() {
  for (const listener of listeners) listener();
}

function readAppearanceMode(): AppearanceMode {
  try {
    const raw = window.localStorage.getItem(APPEARANCE_MODE_STORAGE_KEY);
    if (raw === "light" || raw === "dark" || raw === "system") return raw;
  } catch {
    // Unreadable storage keeps the default.
  }
  return DEFAULT_APPEARANCE_MODE;
}

function getSystemAppearance(): ThemeAppearance {
  return typeof window.matchMedia === "function" && window.matchMedia(MEDIA_QUERY).matches
    ? "dark"
    : "light";
}

function readSnapshot(): ThemeSnapshot {
  const appearanceMode = readAppearanceMode();
  const resolvedTheme = appearanceMode === "system" ? getSystemAppearance() : appearanceMode;
  if (
    lastSnapshot?.appearanceMode === appearanceMode &&
    lastSnapshot.resolvedTheme === resolvedTheme
  ) {
    return lastSnapshot;
  }
  lastSnapshot = { appearanceMode, resolvedTheme };
  return lastSnapshot;
}

/** The native window follows the same mode, so its frame and dialogs match. */
function syncDesktopTheme(mode: AppearanceMode) {
  const bridge: Pick<DesktopBridge, "setTheme"> | undefined = window.desktopBridge;
  if (!bridge || typeof bridge.setTheme !== "function" || lastDesktopTheme === mode) return;
  lastDesktopTheme = mode;
  void bridge.setTheme(mode).catch((cause: unknown) => {
    console.error("Failed to sync the appearance to the desktop window.", {
      mode,
      ...safeErrorLogAttributes(cause),
    });
    if (lastDesktopTheme === mode) lastDesktopTheme = null;
  });
}

function applyTheme(snapshot: ThemeSnapshot, { suppressTransitions = false } = {}) {
  if (typeof document === "undefined") return;
  if (lastAppliedTheme !== snapshot) {
    const root = document.documentElement;
    if (suppressTransitions) root.classList.add("no-transitions");
    applyThemePalette(snapshot.resolvedTheme);
    root.classList.toggle("dark", snapshot.resolvedTheme === "dark");
    lastAppliedTheme = snapshot;
    syncBrowserChromeTheme();
    if (suppressTransitions) {
      // Force a reflow so the no-transitions class takes effect before removal
      void root.offsetHeight;
      requestAnimationFrame(() => root.classList.remove("no-transitions"));
    }
  }
  syncDesktopTheme(snapshot.appearanceMode);
}

if (typeof document !== "undefined" && typeof window !== "undefined") applyTheme(readSnapshot());

function reapply() {
  applyTheme(readSnapshot(), { suppressTransitions: true });
  emitChange();
}

function handleStorageChange(event: StorageEvent) {
  if (event.key === APPEARANCE_MODE_STORAGE_KEY || event.key === null) reapply();
}

const SERVER_SNAPSHOT: ThemeSnapshot = { appearanceMode: "dark", resolvedTheme: "dark" };

let removeWindowListeners: (() => void) | null = null;

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  listeners.push(listener);

  if (!removeWindowListeners) {
    const query = typeof window.matchMedia === "function" ? window.matchMedia(MEDIA_QUERY) : null;
    query?.addEventListener("change", reapply);
    window.addEventListener("storage", handleStorageChange);
    removeWindowListeners = () => {
      query?.removeEventListener("change", reapply);
      window.removeEventListener("storage", handleStorageChange);
    };
    // Changes made while nothing listened (e.g. since first paint) fired no event.
    applyTheme(readSnapshot(), { suppressTransitions: true });
  }

  return () => {
    listeners = listeners.filter((l) => l !== listener);
    if (listeners.length === 0) {
      removeWindowListeners?.();
      removeWindowListeners = null;
    }
  };
}

/** For shortcuts and other handlers outside React that read the theme at event time. */
export function getThemeSnapshot(): ThemeSnapshot {
  if (typeof window === "undefined") return SERVER_SNAPSHOT;
  return lastSnapshot ?? readSnapshot();
}

/** For code outside React (worker pools) that follows the rendered appearance. */
export function subscribeRenderedAppearance(listener: () => void): () => void {
  return subscribe(listener);
}

export function getRenderedAppearance(): ThemeAppearance {
  return getThemeSnapshot().resolvedTheme;
}

/** Returns whether the choice was saved. */
export function setAppearanceMode(mode: AppearanceMode): boolean {
  try {
    window.localStorage.setItem(APPEARANCE_MODE_STORAGE_KEY, mode);
  } catch (cause) {
    console.error("Failed to save the appearance.", { mode, ...safeErrorLogAttributes(cause) });
    return false;
  }
  reapply();
  return true;
}

export function useTheme() {
  const snapshot = useSyncExternalStore(subscribe, getThemeSnapshot, () => SERVER_SNAPSHOT);
  return { ...snapshot, setAppearanceMode } as const;
}

export function useRenderedAppearance(): ThemeAppearance {
  return useTheme().resolvedTheme;
}
