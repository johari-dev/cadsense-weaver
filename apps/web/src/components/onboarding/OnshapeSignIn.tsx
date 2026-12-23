import { T, useGT } from "gt-react";
import { BoxIcon } from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { openOnshapeSignIn, useOnshapeStatus } from "../../state/onshape";
import { SettingsRow } from "../settings/settingsLayout";
import { useSearchableSetting } from "../settings/settingsSearch";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ReadyMark, RowIcon } from "./WelcomeAgentSetup";

/** What the welcome row and the settings row both show. Only the desktop app can sign in or out. */
function useOnshapeSignIn() {
  const gt = useGT();
  const status = useOnshapeStatus();
  // Only the row that opened the window says it was closed, so the message does not outlive the page.
  const [closedEarly, setClosedEarly] = useState(false);
  if (closedEarly && status._tag === "signed-in") setClosedEarly(false);

  const signIn = async () => {
    setClosedEarly(false);
    setClosedEarly((await openOnshapeSignIn()) === "closed");
  };

  const needsDesktopApp = gt`Signing in to Onshape needs the desktop app.`;
  const detail = () => {
    switch (status._tag) {
      case "checking":
        return gt`Checking…`;
      case "signed-in":
        return gt`Signed in as ${{ name: status.name }}`;
      case "unavailable":
        // Only a server the desktop app started can tell who is signed in.
        return isElectron ? gt`Onshape sign-in is not available right now.` : needsDesktopApp;
      case "signing-in":
        return gt`Waiting for you to sign in on Onshape's page…`;
      case "signed-out":
        if (!isElectron) return needsDesktopApp;
        if (closedEarly) return gt`The Onshape window closed before you signed in.`;
        if (status.ended) return gt`Your Onshape session ended. Sign in again to keep editing.`;
        return gt`Optional. Sign in to edit Part Studios next to your chat.`;
    }
  };

  const canSignIn = isElectron && (status._tag === "signed-out" || status._tag === "signing-in");
  return {
    status,
    detail: detail(),
    note: canSignIn
      ? gt`Cadsense Weaver works through your own Onshape session, so it can only open what you can. You sign in on Onshape's page in a separate browser profile on this computer, and agents cannot open that profile. Nothing changes in Onshape until you click Apply.`
      : null,
    signInButton: canSignIn ? (
      <Button size="sm" variant="outline" onClick={() => void signIn()}>
        {status._tag === "signing-in" ? gt`Show window` : gt`Sign in to Onshape`}
      </Button>
    ) : null,
  };
}

/** The Welcome page's optional Onshape row. */
export function OnshapeWelcomeRow() {
  const { status, detail, note, signInButton } = useOnshapeSignIn();
  return (
    <>
      <div className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-2 py-1">
        <RowIcon>
          <BoxIcon className="size-4" />
        </RowIcon>
        <div className="min-w-0 flex-1">
          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product name */}
          <span className="block text-sm font-medium text-foreground">Onshape</span>
          <span role="status" className="block text-xs text-muted-foreground">
            {detail}
          </span>
        </div>
        {status._tag === "signed-in" ? <ReadyMark /> : signInButton}
      </div>
      {note ? (
        <p className="max-w-lg pt-1 pb-2 text-xs leading-relaxed text-muted-foreground">{note}</p>
      ) : null}
    </>
  );
}

/** Beside Start, tells people who skip the row where to find it again. */
export function OnshapeLaterNote() {
  const status = useOnshapeStatus();
  return isElectron && status._tag === "signed-out" ? (
    <span className="text-sm text-muted-foreground">
      <T>You can sign in later from the CAD panel</T>
    </span>
  ) : null;
}

/** The same row in Settings, which also signs out. */
export function OnshapeSettingsRow() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { status, detail, note, signInButton } = useOnshapeSignIn();
  const [signingOut, setSigningOut] = useState(false);
  const signOut = async () => {
    setSigningOut(true);
    try {
      await window.desktopBridge?.signOutOfOnshape();
    } catch {
      // The desktop app is signed out by now, and only failed to delete what it saved.
      toastManager.add({
        type: "error",
        title: gt`Your saved Onshape sign-in could not be deleted`,
        description: gt`You may be signed in again when the app restarts. To try again, sign in and then sign out.`,
      });
    }
    setSigningOut(false);
  };
  return (
    <SettingsRow
      {...setting("onshape-sign-in")}
      description={<span role="status">{detail}</span>}
      status={note}
      control={
        // Stays until sign-out finishes, so a second click cannot land on Sign in.
        isElectron && (signingOut || status._tag === "signed-in") ? (
          <Button
            size="sm"
            variant="outline"
            disabled={signingOut}
            aria-label={gt`Sign out of ${{ server: "Onshape" }}`}
            onClick={() => void signOut()}
          >
            <T>Sign out</T>
          </Button>
        ) : (
          signInButton
        )
      }
    />
  );
}
