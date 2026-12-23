import { assert, describe, it } from "vite-plus/test";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
  mergeWithDefaultKeybindings,
} from "@t3tools/shared/keybindings";

import {
  type KeybindingCommand,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  type ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import {
  findStepFromShortcut,
  formatShortcutLabel,
  isRichTextBoldShortcut,
  isRichTextFormattingShortcut,
  isSidebarToggleShortcut,
  resolveShortcutCommand,
  shouldShowThreadJumpHintsForModifiers,
  shortcutContextForCommand,
  shortcutLabelForCommand,
  type ShortcutEventLike,
} from "./keybindings";

function event(overrides: Partial<ShortcutEventLike> = {}): ShortcutEventLike {
  return {
    key: "j",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...overrides,
  };
}

function modShortcut(
  key: string,
  overrides: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut {
  return {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    modKey: true,
    ...overrides,
  };
}

function whenIdentifier(name: string): KeybindingWhenNode {
  return { type: "identifier", name };
}

function whenNot(node: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "not", node };
}

function whenAnd(left: KeybindingWhenNode, right: KeybindingWhenNode): KeybindingWhenNode {
  return { type: "and", left, right };
}

interface TestBinding {
  shortcut: KeybindingShortcut;
  command: KeybindingCommand;
  whenAst?: KeybindingWhenNode;
}

function compile(bindings: TestBinding[]): ResolvedKeybindingsConfig {
  return bindings.map((binding) => ({
    command: binding.command,
    shortcut: binding.shortcut,
    ...(binding.whenAst ? { whenAst: binding.whenAst } : {}),
  }));
}

describe("thread undo shortcut", () => {
  it("leaves native undo alone inside text fields", () => {
    assert.isNull(
      resolveShortcutCommand(event({ key: "z", ctrlKey: true }), DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "Win32",
        context: { editableFocus: true },
      }),
    );
  });
});

describe("shortcut contexts", () => {
  it("supports when expressions", () => {
    const keybindings = compile([
      {
        shortcut: modShortcut("\\"),
        command: "preview.refresh",
        whenAst: whenAnd(whenIdentifier("previewOpen"), whenNot(whenIdentifier("previewFocus"))),
      },
    ]);
    const resolve = (previewOpen: boolean, previewFocus: boolean) =>
      resolveShortcutCommand(event({ key: "\\", ctrlKey: true }), keybindings, {
        platform: "Win32",
        context: { previewOpen, previewFocus },
      });
    assert.strictEqual(resolve(true, false), "preview.refresh");
    assert.isNull(resolve(false, false));
    assert.isNull(resolve(true, true));
  });

  it("labels a context-only binding in the context its own rule requires", () => {
    const label = (
      command: KeybindingCommand,
      platform: string,
      composerRequiresModifier = false,
    ) =>
      shortcutLabelForCommand(DEFAULT_RESOLVED_KEYBINDINGS, command, {
        platform,
        context: shortcutContextForCommand(DEFAULT_RESOLVED_KEYBINDINGS, command, {
          platform,
          context: { composerRequiresModifier },
        }),
      });
    assert.strictEqual(label("composer.sendAlternate", "Linux", true), "Ctrl+Shift+Enter");
    // Platform identifiers keep their real values: web never gets the desktop-only jumps.
    assert.isNull(label("thread.jump.1", "Linux"));
  });
});

describe("thread navigation helpers", () => {
  it("keeps default thread jumps off the web so the browser can switch tabs", () => {
    const input = event({ key: "1", metaKey: true });
    assert.isNull(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: false },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true },
      }),
      "thread.jump.1",
    );
    assert.isFalse(
      shouldShowThreadJumpHintsForModifiers(
        event({ metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          platform: "MacIntel",
          context: { isDesktop: false },
        },
      ),
    );
    assert.isTrue(
      shouldShowThreadJumpHintsForModifiers(
        event({ metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        {
          platform: "MacIntel",
          context: { isDesktop: true },
        },
      ),
    );
  });
});

describe("bracket shortcuts on Japanese (JIS) keyboards", () => {
  // Chromium on a JIS keyboard reports the "[" key as code BracketRight and "]" as Backslash.
  const options = { platform: "MacIntel", context: { isDesktop: true } };

  // With Shift held off macOS the same JIS keys report "{" and "}"; Brazilian ABNT2 uses these codes too.
  it.each([
    ["MacIntel", "[", "BracketRight", true, "thread.previous"],
    ["MacIntel", "[", "BracketRight", false, "navigation.back"],
    ["Win32", "{", "BracketRight", true, "thread.previous"],
    ["Linux x86_64", "}", "Backslash", true, "thread.next"],
  ] as const)(
    "resolves %s Mod+%s at %s (Shift: %s) to %s",
    (platform, key, code, shiftKey, command) => {
      const mac = platform === "MacIntel";
      const input = event({ key, code, metaKey: mac, ctrlKey: !mac, shiftKey });
      assert.strictEqual(
        resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, { ...options, platform }),
        command,
      );
    },
  );
});

describe("model picker navigation helpers", () => {
  it("keeps default model jumps off the web even while the picker is open", () => {
    const input = event({ key: "3", metaKey: true });
    assert.isNull(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: false, modelPickerOpen: true },
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true, modelPickerOpen: true },
      }),
      "modelPicker.jump.3",
    );
    assert.strictEqual(
      resolveShortcutCommand(input, DEFAULT_RESOLVED_KEYBINDINGS, {
        platform: "MacIntel",
        context: { isDesktop: true, modelPickerOpen: false },
      }),
      "thread.jump.3",
    );
  });
});

describe("chat/editor shortcuts", () => {
  it("preserves a user-configured thread panel shortcut instead of its default", () => {
    const bindings = mergeWithDefaultKeybindings(
      compile([
        {
          shortcut: modShortcut("b", { altKey: true, shiftKey: true }),
          command: "threadPanel.toggle",
        },
      ]),
    );

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "b", metaKey: true, altKey: true, shiftKey: true }),
        bindings,
        { platform: "MacIntel" },
      ),
      "threadPanel.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(event({ key: "b", metaKey: true, shiftKey: true }), bindings, {
        platform: "MacIntel",
      }),
    );
  });
});

describe("cross-command precedence", () => {
  it("uses when + order so a later focused rule overrides a global rule", () => {
    const keybindings = compile([
      { shortcut: modShortcut("n"), command: "chat.new" },
      {
        shortcut: modShortcut("n"),
        command: "preview.focusUrl",
        whenAst: whenIdentifier("previewFocus"),
      },
    ]);
    const resolve = (previewFocus: boolean) =>
      resolveShortcutCommand(event({ key: "n", metaKey: true }), keybindings, {
        platform: "MacIntel",
        context: { previewFocus },
      });
    assert.strictEqual(resolve(true), "preview.focusUrl");
    assert.strictEqual(resolve(false), "chat.new");
  });
});

describe("resolveShortcutCommand", () => {
  it("keeps the two effort shortcuts distinct on French AZERTY and Dvorak", () => {
    const resolve = (code: string, key: string) =>
      resolveShortcutCommand(
        event({ code, key, ctrlKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel", context: { composerFocus: true, editableFocus: true } },
      );
    assert.equal(resolve("Comma", "."), "composer.decreaseEffort");
    assert.equal(resolve("Period", "/"), "composer.increaseEffort");
    assert.equal(resolve("KeyW", "<"), "composer.decreaseEffort");
    assert.equal(resolve("KeyE", ">"), "composer.increaseEffort");
  });

  it("matches punctuation shortcuts by physical key across keyboard layouts", () => {
    const keybindings = compile([
      { shortcut: modShortcut("'", { shiftKey: true }), command: "rightPanel.toggle" },
    ]);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "@", code: "Quote", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
      "rightPanel.toggle",
    );
    assert.isNull(
      resolveShortcutCommand(
        event({ key: '"', code: "Digit2", metaKey: true, shiftKey: true }),
        keybindings,
        { platform: "MacIntel" },
      ),
    );
  });

  it("matches Option-modified letters using the physical key code on macOS", () => {
    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "∫", code: "KeyB", metaKey: true, altKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        { platform: "MacIntel" },
      ),
      "rightPanel.toggle",
    );
  });

  it("matches non-Latin layout letters using the physical key code", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "rightPanel.toggle" }]);

    assert.strictEqual(
      resolveShortcutCommand(event({ key: "в", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "rightPanel.toggle",
    );
  });

  it("ignores the physical key code when the layout types a different Latin letter", () => {
    const keybindings = compile([{ shortcut: modShortcut("d"), command: "rightPanel.toggle" }]);

    assert.isNull(
      resolveShortcutCommand(event({ key: "a", code: "KeyD", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
    );
    assert.strictEqual(
      resolveShortcutCommand(event({ key: "d", code: "KeyL", metaKey: true }), keybindings, {
        platform: "MacIntel",
      }),
      "rightPanel.toggle",
    );
  });
});

describe("isRichTextBoldShortcut", () => {
  it("leaves the chord to the sidebar toggle when no text is selected", () => {
    const modB = event({ key: "b", metaKey: true });
    assert.isFalse(isRichTextBoldShortcut(modB, { isCollapsed: true }));
    assert.isFalse(isRichTextBoldShortcut(modB, null));
  });
});

describe("isRichTextFormattingShortcut", () => {
  it("lets app commands claim Mod+Shift+B and Mod+Shift+I before Tiptap's Mod-B and Mod-I", () => {
    assert.isTrue(isRichTextFormattingShortcut(event({ key: "B", metaKey: true, shiftKey: true })));
    assert.isTrue(isRichTextFormattingShortcut(event({ key: "I", ctrlKey: true, shiftKey: true })));
  });
});

describe("composer shortcuts", () => {
  it.each(["MacIntel"])(
    "reserves the alternate send chord for the focused composer on %s",
    (platform) => {
      const modifier = {
        metaKey: platform === "MacIntel",
        ctrlKey: platform !== "MacIntel",
      };
      const shiftedEnter = event({ key: "Enter", shiftKey: true, ...modifier });
      for (const composerRequiresModifier of [false, true]) {
        const context = {
          composerFocus: true,
          turnRunning: true,
          composerRequiresModifier,
        };
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context,
          }),
          composerRequiresModifier ? "composer.sendAlternate" : "thread.steerQueuedMessage",
        );
        assert.strictEqual(
          shortcutLabelForCommand(DEFAULT_RESOLVED_KEYBINDINGS, "composer.sendAlternate", {
            platform,
            context,
          }),
          formatShortcutLabel(
            modShortcut("enter", { shiftKey: composerRequiresModifier }),
            platform,
          ),
        );
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context: { ...context, composerFocus: false },
          }),
          "thread.steerQueuedMessage",
        );
        assert.strictEqual(
          resolveShortcutCommand(shiftedEnter, DEFAULT_RESOLVED_KEYBINDINGS, {
            platform,
            context: { ...context, turnRunning: false },
          }),
          composerRequiresModifier ? "composer.sendAndNextThread" : "thread.steerQueuedMessage",
        );
      }
    },
  );

  it("binds Ctrl+Enter to send the first queued message without hijacking other inputs", () => {
    const ctrlEnter = event({ key: "Enter", ctrlKey: true });
    const resolve = (platform: string, context: Record<string, boolean>) =>
      resolveShortcutCommand(ctrlEnter, DEFAULT_RESOLVED_KEYBINDINGS, { platform, context });

    assert.strictEqual(
      resolve("MacIntel", { composerFocus: true, editableFocus: true, composerEmpty: false }),
      "thread.steerQueuedMessage",
    );
    for (const platform of ["MacIntel", "Win32", "Linux"]) {
      assert.isNull(resolve(platform, { editableFocus: true, composerFocus: false }));
    }
    for (const platform of ["Win32", "Linux"]) {
      assert.strictEqual(resolve(platform, { turnRunning: true }), "thread.steerQueuedMessage");
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: true,
          turnRunning: true,
        }),
        "thread.steerQueuedMessage",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: false,
          turnRunning: true,
        }),
        "composer.sendAlternate",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: true,
          turnRunning: false,
        }),
        "thread.steerQueuedMessage",
      );
      assert.strictEqual(
        resolve(platform, {
          composerFocus: true,
          editableFocus: true,
          composerEmpty: false,
          turnRunning: false,
        }),
        "composer.sendAndNextThread",
      );
    }
  });

  const altEffortBindings = compileResolvedKeybindingsConfig([
    { key: "mod+alt+e", command: "composer.effort", when: "!previewFocus" },
  ]);

  it("leaves AltGr text entry alone with a custom Alt binding", () => {
    for (const platform of ["Win32", "Linux"]) {
      const input = event({
        key: "€",
        code: "KeyE",
        ctrlKey: true,
        altKey: true,
        getModifierState: (key) => key === "AltGraph",
      });
      assert.isNull(resolveShortcutCommand(input, altEffortBindings, { platform }));
      assert.strictEqual(
        resolveShortcutCommand({ ...input, getModifierState: () => false }, altEffortBindings, {
          platform,
        }),
        "composer.effort",
      );
    }
  });

  it("reads context only once a binding the caller handles matches the key", () => {
    let reads = 0;
    const readContext = () => {
      reads += 1;
      return { composerFocus: true, editableFocus: true, composerRequiresModifier: true };
    };
    const options = { platform: "MacIntel", readContext };

    assert.isNull(
      resolveShortcutCommand(event({ key: "a" }), DEFAULT_RESOLVED_KEYBINDINGS, options),
    );
    assert.isFalse(
      isSidebarToggleShortcut(
        event({ key: "k", metaKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
    );
    assert.strictEqual(reads, 0);

    assert.strictEqual(
      resolveShortcutCommand(
        event({ key: "Enter", metaKey: true, shiftKey: true }),
        DEFAULT_RESOLVED_KEYBINDINGS,
        options,
      ),
      "composer.sendAndNextThread",
    );
    assert.isAbove(reads, 0);
  });
});

describe("findStepFromShortcut", () => {
  it("steps with Cmd+G on macOS and Ctrl+G elsewhere", () => {
    assert.strictEqual(findStepFromShortcut(event({ key: "g", metaKey: true }), "MacIntel"), 1);
    assert.strictEqual(
      findStepFromShortcut(event({ key: "G", metaKey: true, shiftKey: true }), "MacIntel"),
      -1,
    );
    assert.isNull(findStepFromShortcut(event({ key: "g", ctrlKey: true }), "MacIntel"));
    assert.strictEqual(findStepFromShortcut(event({ key: "g", ctrlKey: true }), "Win32"), 1);
    assert.isNull(findStepFromShortcut(event({ key: "g", metaKey: true }), "Win32"));
  });
});
