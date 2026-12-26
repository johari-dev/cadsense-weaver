import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { PackagePlusIcon } from "lucide-react";

import { useOwnerWindow } from "../../lib/ownerWindow";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { HeaderButton } from "../CadToolRail";
import { startSlots } from "../start/startSlots";

/**
 * The way to another CAD while one is open: the first screen, which opens a link in a project of its own.
 * A chat has one CAD, so this one keeps its part and what was changed in it.
 */
export function CadOpenAnother({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const navigate = useNavigate();
  const isHere = usePrimaryEnvironmentId() === threadRef.environmentId;
  // As for "New thread": a chat in a window of its own cannot open another one there.
  const isOwnWindow = useOwnerWindow() !== window;
  if (!startSlots.isOffered || !isHere || isOwnWindow) return null;
  return (
    <HeaderButton
      icon={PackagePlusIcon}
      label={gt`Open another CAD`}
      onClick={() => void navigate({ to: "/new" })}
    />
  );
}
