import { type RuntimeMode } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { ComposerHandleContext } from "../../composerHandleContext";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import { Menu, MenuPopup, MenuTrigger } from "../ui/menu";
import { PortalContainerContext } from "../ui/portal-container";
import {
  focusRequestedPermission,
  markOpenToPermissions,
  useComposerMenuProps,
} from "./composerEventScope";
import type { ChatComposerHandle } from "./ChatComposer";
import { ComposerPermissionsSection } from "./ComposerFooterControls";
import { resolveRuntimeModeOption, runtimeModeOptions } from "./runtimeModeConfig";

const options = runtimeModeOptions.map((mode) => resolveRuntimeModeOption(mode));

// Mirrors the overflow menu, which holds the Permissions section.
function OverflowMenu() {
  const [mode, setMode] = useState<RuntimeMode>("full-access");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const composerMenuProps = useComposerMenuProps(triggerRef);
  return (
    <>
      <Menu onOpenChangeComplete={(open) => focusRequestedPermission(open, triggerRef.current)}>
        <MenuTrigger ref={triggerRef}>More</MenuTrigger>
        <MenuPopup {...composerMenuProps}>
          <ComposerPermissionsSection
            runtimeMode={mode}
            runtimeModeOptions={options}
            onRuntimeModeChange={setMode}
          />
        </MenuPopup>
      </Menu>
      <p role="status">{mode}</p>
    </>
  );
}

it("reaches Permissions with arrow keys, previews, and picks with Enter", async () => {
  await using screen = await render(<OverflowMenu />, { router: false }); // no routes involved
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await expect.element(trigger).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "Supervised" });
  await expect.element(supervised).toHaveFocus();
  await expect
    .element(supervised)
    .toHaveAccessibleDescription("Ask before commands and file changes.");

  await userEvent.keyboard("{ArrowRight}");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Auto-accept edits" }))
    .toHaveFocus();
  await userEvent.keyboard("{ArrowLeft}{ArrowLeft}");
  await expect.element(page.getByRole("menuitemradio", { name: "Supervised" })).toHaveFocus();

  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(screen.getByRole("status")).toHaveTextContent("auto-accept-edits");
  await expect
    .element(page.getByRole("menuitemradio", { name: "Supervised" }))
    .not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
});

it("leaves focus on the trigger after Shift+Tab out of the menu", async () => {
  const focusAtEnd = vi.fn();
  const composer = { current: { focusAtEnd } as unknown as ChatComposerHandle };
  await using screen = await render(
    <ComposerHandleContext value={composer}>
      <OverflowMenu />
    </ComposerHandleContext>,
    { router: false }, // no routes involved
  );
  const trigger = screen.getByRole("button", { name: "More" });
  await userEvent.tab();
  await userEvent.keyboard("{ArrowDown}");
  const supervised = page.getByRole("menuitemradio", { name: "Supervised" });
  await expect.element(supervised).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(supervised).not.toBeInTheDocument();
  await expect.element(trigger).toHaveFocus();
  expect(focusAtEnd).not.toHaveBeenCalled();
});

it("focuses the checked permission and navigates with Left and Right arrows in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <OverflowMenu />
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    { router: false },
  );

  const trigger = popoutWindow.document.querySelector<HTMLButtonElement>("button");
  if (trigger === null) throw new Error("expected pop-out menu trigger");
  markOpenToPermissions(trigger);
  await act(async () => {
    trigger.click();
  });

  await vi.waitFor(() => {
    expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
  });

  const press = (key: string) =>
    act(async () => {
      const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
      popoutWindow.document.activeElement?.dispatchEvent(
        new PopoutKeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
      );
    });

  await press("ArrowLeft");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Auto");

  await press("ArrowRight");
  expect(popoutWindow.document.activeElement?.getAttribute("aria-label")).toBe("Full access");
});
