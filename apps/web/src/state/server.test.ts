import { EnvironmentId, type KeybindingRule, type ServerConfig } from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";
import { Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS } from "../connection/runtime";
import { resolveShortcutCommand } from "../keybindings";
import {
  createProviderLastCheckedAtAtom,
  latestProviderCheckedAt,
  primaryServerConfigAtom,
  primaryServerKeybindingsAtom,
  providerManualRefreshStampAtom,
} from "./server";

const A = EnvironmentId.make("a");

// The reporter's swap: Cmd+N opens a local thread instead of a regular one.
const SWAPPED: KeybindingRule[] = [{ key: "mod+n", command: "chat.newLocal" }];

function config(rules: readonly KeybindingRule[]) {
  return {
    keybindings: compileResolvedKeybindingsConfig(rules),
    providers: [],
  } as unknown as ServerConfig;
}

function makeHarness(primaryConfig: ServerConfig | null) {
  const registry = AtomRegistry.make({
    initialValues: [[primaryServerConfigAtom, primaryConfig]],
  });
  registries.push(registry);
  const keybindings = () => registry.get(primaryServerKeybindingsAtom);
  return {
    keybindings,
    cmdN: () =>
      resolveShortcutCommand(
        { key: "n", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        keybindings(),
        { platform: "MacIntel" },
      ),
  };
}

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("primaryServerKeybindingsAtom", () => {
  it("uses the defaults until the server's config loads", () => {
    expect(makeHarness(null).cmdN()).toBe("chat.new");
    expect(makeHarness(config(SWAPPED)).cmdN()).toBe("chat.newLocal");
  });

  it("produces identical shortcuts for overrides-only defaults, custom bindings, and unbinds", () => {
    const emptyOverrides = makeHarness(config([]));
    expect(emptyOverrides.keybindings()).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(emptyOverrides.cmdN()).toBe("chat.new");

    const unbindCmdN: KeybindingRule[] = [
      { key: "mod+n", command: "chat.new", when: "false" },
      { key: "mod+shift+o", command: "chat.new" },
    ];
    const resolvedFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "chat.new"),
      ...unbindCmdN,
    ]);
    const overrides = extractKeybindingOverrides(resolvedFull);
    expect(overrides).toHaveLength(2);
    const withUnbind = makeHarness({ ...config([]), keybindings: overrides });
    expect(withUnbind.cmdN()).toBeNull();
    expect(
      resolveShortcutCommand(
        { key: "o", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        withUnbind.keybindings(),
        { platform: "MacIntel" },
      ),
    ).toBe("chat.new");

    // Re-declaring default `thread.steerQueuedMessage` rules after `composer.sendAlternate` preserves
    // both `Mod+Shift+Enter` and `Ctrl+Enter` steer precedence under `composerRequiresModifier`.
    const reorderedSteerFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "thread.steerQueuedMessage"),
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command === "thread.steerQueuedMessage"),
    ]);
    const extractedSteer = extractKeybindingOverrides(reorderedSteerFull);
    expect(extractedSteer).toBe(reorderedSteerFull);
    const withReorderedSteer = makeHarness({ ...config([]), keybindings: extractedSteer });
    for (const composerRequiresModifier of [false, true]) {
      for (const platform of ["MacIntel", "Win32"] as const) {
        const modifier = {
          metaKey: platform === "MacIntel",
          ctrlKey: platform !== "MacIntel",
        };
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: true, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: true,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: false,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe(
          platform === "MacIntel"
            ? "thread.steerQueuedMessage"
            : composerRequiresModifier
              ? null
              : "composer.sendAlternate",
        );
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: composerRequiresModifier, altKey: false },
            emptyOverrides.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("composer.sendAndNextThread");
      }
    }
  });
});

describe("web server config subscription options", () => {
  it("enables on-demand provider catalogs, digests, and status deltas for web and desktop", () => {
    expect(WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS).toMatchObject({
      hostPressure: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
    });
  });
});

describe("provider last checked timestamp", () => {
  it("reflects manual refresh when server checkedAt stays unchanged and yields to newer server updates", () => {
    const registry = AtomRegistry.make();
    const providersAtom = Atom.make<ReadonlyArray<{ readonly checkedAt: string }> | null>([
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T01:00:00.000Z" },
    ]);
    const manualStampAtom = providerManualRefreshStampAtom(A);
    const lastCheckedAtAtom = createProviderLastCheckedAtAtom(providersAtom, manualStampAtom);

    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T01:00:00.000Z");

    const beforeRefresh = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:00:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // Survives Settings unmount/remount while serverCheckedAt is unchanged.
    const unmount = registry.subscribe(lastCheckedAtAtom, () => {});
    unmount();
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // A later manual refresh while serverCheckedAt is still unchanged advances the label again.
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:20:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:20:00.000Z");

    // Once a real provider change pushes a new server checkedAt, prefer the authoritative server stamp.
    registry.set(providersAtom, [
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T04:25:00.000Z" },
    ]);
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    // A manual stamp recorded on completion after a concurrent push uses the latest serverCheckedAt
    // without stepping backwards if the server clock is ahead of the client clock.
    const latestOnSuccess = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:24:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:30:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:30:00.000Z");

    registry.set(providersAtom, []);
    expect(registry.get(lastCheckedAtAtom)).toBeNull();
  });
});
