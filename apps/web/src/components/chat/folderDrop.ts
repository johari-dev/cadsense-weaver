import type { ProviderRuntimeModeLimit, RuntimeMode } from "@t3tools/contracts";

export function resolveLocalFilePath(
  file: File,
  getPathForFile: ((file: File) => string) | undefined,
): string | null {
  const path = getPathForFile?.(file);
  return typeof path === "string" && path.length > 0 ? path : null;
}

export function canFallbackLocalFileToPath(input: {
  readonly runtimeMode: RuntimeMode;
  readonly runtimeModeLimits: ReadonlyArray<ProviderRuntimeModeLimit>;
  readonly canInsertComposerText: boolean;
}): boolean {
  return (
    input.canInsertComposerText &&
    input.runtimeMode === "full-access" &&
    !input.runtimeModeLimits.some((limit) => limit.mode === "full-access")
  );
}
