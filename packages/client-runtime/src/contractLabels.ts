/**
 * Translatable copies of the English labels in `@t3tools/contracts` helpers. Same ids, same
 * English; apps call these instead of the contracts helpers so the text follows the UI language.
 */
import {
  type ProviderRuntimeModeLimit,
  RUN_STOPPED_BY_PROVIDER_REASON,
  RUN_STOPPED_BY_USER_REASON,
  type RuntimeMode,
} from "@t3tools/contracts";
import type { IdleCompactionMode } from "@t3tools/contracts/settings";
import { mSource, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

// Other stop reasons are an agent's own words and show as written.
const RUN_STOP_REASON_LABELS: Readonly<Record<string, string>> = {
  [RUN_STOPPED_BY_USER_REASON]: msg("Stopped by user"),
  [RUN_STOPPED_BY_PROVIDER_REASON]: msg("Stopped by the provider"),
};

export function runStopReasonLabel(reason: string, resolve: M = mSource): string {
  const label = RUN_STOP_REASON_LABELS[reason];
  return label === undefined ? reason : resolve(label);
}

/** Why a provider cannot run `mode` in the current folder, or undefined when it can. */
export function providerRuntimeModeLimitMessage(
  limits: ReadonlyArray<ProviderRuntimeModeLimit> | undefined,
  mode: RuntimeMode,
  resolve: M = mSource,
): string | undefined {
  const limit = limits?.find((candidate) => candidate.mode === mode);
  if (limit === undefined) return undefined;
  // Only Claude's auto mode reports limits today.
  switch (limit.reason) {
    case "managed-settings":
      return resolve(msg("Your organization's Claude settings turn auto mode off."));
    case "user-settings":
      return resolve(msg("Your Claude settings turn auto mode off."));
    case "project-settings":
      return resolve(msg("This project's Claude settings turn auto mode off."));
    case "settings":
      return resolve(msg("Claude's settings turn auto mode off."));
  }
}

export const backgroundCompactionDescription = msg`Prepare context while the agent works with ${{ providers: "Codex, Claude, OpenCode 1.x" }}. For ${{ openCode: "OpenCode 2.3.1+" }}, changes apply the next time Cadsense Weaver starts. In Codex tests, pauses fell from 7–8 seconds to about 20 ms. Codex requires remote compaction v2 and applies changes on the next turn.`;

const IDLE_COMPACTION_MODE_LABELS: Record<IdleCompactionMode | "default", string | Msg> = {
  default: msg("Use default"),
  onReturn: msg("When you return"),
  beforeCacheExpires: msg("Before the cache expires (beta)"),
  off: msg({ context: "idle compaction mode" })`Never`,
};

/** @public Labels for `IDLE_COMPACTION_MODES` values, plus the per-instance "default". */
export function idleCompactionModeLabel(
  mode: IdleCompactionMode | "default",
  resolve: M = mSource,
): string {
  return resolve(IDLE_COMPACTION_MODE_LABELS[mode]);
}
