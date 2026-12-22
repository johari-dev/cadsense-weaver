import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { MarkdownThreadLink } from "./MarkdownThreadLink";

const state = vi.hoisted(() => ({
  reply: null as unknown,
}));
vi.mock(import("../../state/threads"), async () => {
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const unloaded = EffectAtom.make(null);
  return { environmentThreadShells: { quietThreadShellAtom: () => unloaded } as never };
});
vi.mock(import("../../state/entities"), () => ({
  readThreadShell: (() => null) as never,
  useProject: (ref: { projectId: string } | null) =>
    ref?.projectId === "essay-project" ? ({ title: "Essays" } as never) : null,
}));
vi.mock(import("../ProjectFavicon"), () => ({
  ProjectFavicon: () => (
    <span role="img" aria-label="Essays project icon">
      P
    </span>
  ),
}));
vi.mock(import("../ThreadChipHoverCard"), () => ({ ThreadChipHoverCard: () => <span /> }));
vi.mock(import("../contextChipParts"), () => ({
  UnresolvedChip: ({ label }: { label: string }) => <span>{label}</span>,
}));
vi.mock(import("../../state/orchestration"), () => ({
  orchestrationEnvironment: { threadLinkMetadata: () => state.reply } as never,
}));

function setup() {
  const reply = Atom.make<
    AsyncResult.AsyncResult<Record<string, { title: string; projectId: ProjectId | null }>, string>
  >(AsyncResult.initial());
  state.reply = reply;
  return { reply, registry: AtomRegistry.make() };
}

it("resolves an unloaded thread with its icon and the correct destination", async () => {
  const { reply, registry } = setup();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const environmentId = EnvironmentId.make("environment");
  const threadId = ThreadId.make("older-thread");
  await using screen = await render(
    <RegistryContext value={registry}>
      <MarkdownThreadLink
        environmentId={environmentId}
        link={{ environmentId, threadId }}
        label={null}
      />
    </RegistryContext>,
  );
  const placeholder = screen.getByRole("link", { name: "Thread, Thread", exact: true });
  await expect.element(placeholder).toBeVisible();
  await act(() => registry.set(reply, AsyncResult.failure(Cause.fail("offline"))));
  await expect.element(placeholder).toBeVisible();
  await act(() =>
    registry.set(
      reply,
      AsyncResult.success({
        [threadId]: { title: "Older essay", projectId: ProjectId.make("essay-project") },
      }),
    ),
  );
  const link = screen.getByRole("link", { name: "Thread, Older essay" });
  await expect.element(link).toBeVisible();
  await expect.element(screen.getByRole("img", { name: "Essays project icon" })).toBeVisible();
  await link.click();
  await vi.waitFor(() =>
    expect(screen.router?.state.location.pathname).toBe("/environment/older-thread"),
  );
  await act(() => registry.set(reply, AsyncResult.success({})));
  await expect
    .element(screen.getByText("Thread no longer available", { exact: true }))
    .toBeVisible();
});
