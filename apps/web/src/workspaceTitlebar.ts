// Match the sidebar gap during a drag, before pointer-up commits its visibility.
// A macOS thread pop-out has no sidebar, so its title starts where the main window's sidebar
// toggle draws its icon: past the native window buttons, by the same gap. It wins over the
// collapsed-sidebar insets a narrow pop-out would otherwise match.
export const COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS =
  "[[data-popout-window-buttons]_&]:pl-[calc(var(--desktop-window-controls-inset,90px)+(var(--workspace-titlebar-control-size)-1rem)/2)]! [[data-sidebar-state=collapsed]:not([data-sidebar-drag-state=expanded])_&]:pl-[var(--workspace-titlebar-content-left)] [[data-sidebar-drag-state=collapsed]_&]:pl-[var(--workspace-titlebar-content-left)] max-md:[[data-sidebar-state=expanded]_&]:pl-[var(--workspace-titlebar-content-left)] [[data-sidebar-drag-state]_&]:transition-none!";
