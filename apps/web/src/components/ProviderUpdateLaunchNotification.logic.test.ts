import { describe, expect, it } from "vite-plus/test";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";

import {
  canOneClickUpdateProviderCandidate,
  isProviderUpdateCandidate,
  isProviderSettingsUpdateCandidate,
  reuseProviderUpdateCandidates,
  type ProviderUpdateCandidate,
} from "./ProviderUpdateLaunchNotification.logic";

const checkedAt = "2026-04-23T10:00:00.000Z";
const laterCheckedAt = "2026-04-23T10:01:00.000Z";

const driver = (value: string) => ProviderDriverKind.make(value);
const instanceId = (value: string) => ProviderInstanceId.make(value);

function provider(input: {
  readonly driver: ReturnType<typeof ProviderDriverKind.make>;
  readonly instanceId?: ReturnType<typeof ProviderInstanceId.make>;
  readonly enabled?: boolean;
  readonly version?: string | null;
  readonly latestVersion?: string | null;
  readonly canUpdate?: boolean;
  readonly updateCommand?: string | null;
  readonly updateState?: ServerProvider["updateState"];
  readonly advisoryStatus?: NonNullable<ServerProvider["versionAdvisory"]>["status"];
}): ServerProvider {
  const result: ServerProvider = {
    instanceId: input.instanceId ?? instanceId(String(input.driver)),
    driver: input.driver,
    enabled: input.enabled ?? true,
    installed: true,
    version: input.version ?? "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    versionAdvisory: {
      status: input.advisoryStatus ?? "behind_latest",
      currentVersion: input.version ?? "1.0.0",
      latestVersion: "latestVersion" in input ? input.latestVersion : "1.1.0",
      updateCommand: "updateCommand" in input ? input.updateCommand : "npm install -g provider",
      canUpdate: input.canUpdate ?? true,
      checkedAt,
      message: "Update available.",
    },
  };

  if (input.updateState) {
    return { ...result, updateState: input.updateState };
  }

  return result;
}

function updateCandidate(input: Parameters<typeof provider>[0]): ProviderUpdateCandidate {
  return provider(input) as ProviderUpdateCandidate;
}

describe("provider update launch notification logic", () => {
  it("keeps update targets across check-time refreshes until the chosen instance changes", () => {
    const a = provider({ driver: driver("codex"), instanceId: instanceId("codex-a") });
    const b = provider({ driver: driver("codex"), instanceId: instanceId("codex-b") });
    const at = (id: string, time: string): ServerProvider => ({
      ...(id === "codex-a" ? a : b),
      checkedAt: time,
    });
    const first = reuseProviderUpdateCandidates(null, [
      at("codex-a", laterCheckedAt),
      at("codex-b", checkedAt),
    ]);
    expect(first.map((candidate) => candidate.instanceId)).toEqual(["codex-a"]);

    const refreshedA = reuseProviderUpdateCandidates(first, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", checkedAt),
    ]);
    expect(refreshedA).toBe(first);

    const refreshedB = reuseProviderUpdateCandidates(refreshedA, [
      at("codex-a", "2026-04-23T10:01:30.000Z"),
      at("codex-b", "2026-04-23T10:02:00.000Z"),
    ]);
    expect(refreshedB.map((candidate) => candidate.instanceId)).toEqual(["codex-b"]);
  });

  it("offers one-click updates for a managed runtime that has no update command", () => {
    const candidate = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      updateCommand: null,
    });
    const manual = updateCandidate({
      driver: driver("antigravity"),
      latestVersion: "1.5.18",
      canUpdate: false,
      updateCommand: null,
    });

    expect(canOneClickUpdateProviderCandidate(candidate, [candidate])).toBe(true);
    expect(canOneClickUpdateProviderCandidate(manual, [manual])).toBe(false);
    expect(isProviderSettingsUpdateCandidate(candidate)).toBe(true);
    expect(isProviderSettingsUpdateCandidate(manual)).toBe(false);
  });
});

it("does not offer incompatible latest versions and restores suggestions after policy relaxation", () => {
  const installed = provider({ driver: driver("codex") });
  for (const latestVersionStatus of ["broken", "unsupported", "supported", "unknown"] as const) {
    const snapshot: ServerProvider = {
      ...installed,
      compatibilityAdvisory: {
        status: "supported",
        latestVersionStatus,
        message: null,
        recommendedRange: null,
        recommendedVersion: null,
      },
    };
    const expected = latestVersionStatus === "supported" || latestVersionStatus === "unknown";
    expect(isProviderUpdateCandidate(snapshot)).toBe(expected);
    expect(isProviderSettingsUpdateCandidate(snapshot)).toBe(expected);
  }
});
