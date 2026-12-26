// oxlint-disable effecttsgo/node-builtin-import -- starts a real Electron process on a scratch profile
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { beforeAll, describe, expect, it } from "vite-plus/test";

import type { Observations } from "./testing/harness.ts";

// Failures these guard against: a call the app has no use for, or that the page's client changes; a
// write through a page that is wrong, on another version or holding a key; a write sent twice, or
// called "not sent" when it may have landed; anything sent after a block; two calls overlapping; a
// hidden page that stays, or one that closes while in use or on show.

const STUDIO = `/api/v17/partstudios/d/${"d".repeat(24)}/w/${"a".repeat(24)}/e/${"e".repeat(24)}`;
const ADD = `POST ${STUDIO}/features`;
const READ = `GET ${STUDIO}/features`;
const headers = { "x-api-version": "v17" };
const unknownResult = { error: "OnshapeUnavailableError", maybeSent: true };
const notSent = { error: "OnshapeUnavailableError", maybeSent: false };
const read = { status: 200, headers, body: { ok: true } };

// Outside Electron, its package exports the path of the executable.
const electronPath = NodeModule.createRequire(import.meta.url)("electron") as string;

let seen: Observations;

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- one Electron runs every scenario here: 8 s on a fast machine, and the default is 10 s.
beforeAll(async () => {
  const profile = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onshape-explorer-"));
  try {
    const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
      electronPath,
      [
        // CI machines have no display and do not allow the Chromium sandbox's user namespaces.
        "--ozone-platform=headless",
        "--no-sandbox",
        "--disable-gpu",
        `--user-data-dir=${profile}`,
        NodePath.join(import.meta.dirname, "testing/harness.ts"),
      ],
      { maxBuffer: 64 * 1024 * 1024, timeout: 55_000 },
    );
    const line = stdout.split("\n").find((text) => text.startsWith("OBSERVATIONS "));
    seen = JSON.parse(line?.slice("OBSERVATIONS ".length) ?? "null") as Observations;
  } finally {
    NodeFS.rmSync(profile, { recursive: true, force: true });
  }
}, 60_000);

describe("OnshapeExplorer", () => {
  it("sends every call the app needs, once each, through one page", () => {
    const { outcomes, sent, pageLoads } = seen.everyAllowedCall;
    expect(outcomes).toEqual(outcomes.map(() => read));
    expect(sent).toEqual([
      `GET /api/v17/documents/d/${"d".repeat(24)}/workspaces`,
      `POST /api/v17/documents/d/${"d".repeat(24)}/workspaces`,
      `DELETE /api/v17/documents/d/${"d".repeat(24)}/workspaces/${"a".repeat(24)}`,
      `GET /api/v17/documents/d/${"d".repeat(24)}/w/${"a".repeat(24)}/currentmicroversion`,
      READ,
      ADD,
      `POST ${STUDIO}/features/updates`,
      `POST ${STUDIO}/features/rollback`,
      `POST ${STUDIO.replace("partstudios", "assemblies")}/transformedinstances`,
      `POST ${STUDIO.replace("partstudios", "assemblies")}/features`,
      `POST ${STUDIO.replace("partstudios", "metadata")}/p/J%2FH%2BD`,
      `POST ${STUDIO.replace("partstudios", "variables")}/variables`,
      `POST ${STUDIO}/features/featureid/Fa%2Fb%2Bc_0`,
      `DELETE ${STUDIO}/features/featureid/Fa%2Fb%2Bc_0`,
      `POST ${STUDIO}/featurescript`,
      `POST /api/v17/documents/${"d".repeat(24)}/workspaces/${"a".repeat(24)}/merge`,
      `POST /api/v17/documents/${"d".repeat(24)}/w/${"a".repeat(24)}/restore/m/${"e".repeat(24)}`,
    ]);
    expect(pageLoads).toBe(1);
  });

  it("sends the body as given, with only the page's own headers", () => {
    const { expected, request } = seen.bodyAndHeaders;
    expect(request?.body).toBe(expected);
    expect(request?.headers).toMatchObject({
      "content-type": "application/json;charset=UTF-8; qs=0.09",
      "x-xsrf-token": "token-1",
    });
  });

  it("leaves the body out when Onshape sends none", () => {
    expect(seen.emptyAnswer.first).toEqual({ status: 200, headers: {} });
  });

  it("refuses calls that are not on the list before opening the page", () => {
    const refusals = [
      seen.queryRefused,
      seen.otherPathRefused,
      seen.otherMethodRefused,
      seen.versionWorkspaceRefused,
      seen.badIdRefused,
      seen.encodedIdRefused,
      seen.encodedWorkspaceRefused,
      seen.climbingIdRefused,
      seen.climbingInsideIdRefused,
      seen.missingBodyRefused,
      seen.listElsewhereRefused,
      seen.tableWithoutListRefused,
      seen.unexpectedBodyRefused,
    ];
    expect(seen.oddIdsRefused.sent).toEqual([]);
    expect(seen.oddIdsRefused.outcomes).toEqual(seen.oddIdsRefused.outcomes.map(() => notSent));
    expect(refusals).toEqual(refusals.map(() => ({ outcome: notSent, sent: [], pageLoads: 0 })));
  });

  it("sends nothing when the page speaks another API version", () => {
    expect(seen.otherVersion).toMatchObject({
      outcome: { error: "OnshapeVersionMismatchError", actual: "v18" },
      sent: [],
    });
  });

  it("sends nothing when the page's client would call something else", () => {
    expect(seen.otherHost).toMatchObject({ outcome: notSent, sent: [] });
    expect(seen.movedOperation).toMatchObject({ outcome: notSent, sent: [] });
  });

  it("sends nothing when the page is not a working Explorer", () => {
    expect(seen.pageWithoutClient).toEqual({ outcome: notSent, sent: [], windowOpen: false });
    expect(seen.offlinePage).toMatchObject({ outcome: notSent, sent: [] });
    expect(seen.brokenPage).toMatchObject({ outcome: notSent, sent: [] });
    expect(seen.challengedPage).toMatchObject({
      outcome: { error: "OnshapeBlockedError", reason: "blocked" },
      sent: [],
    });
  });

  it("stops at once when Onshape refuses what the page needs to start", () => {
    const limited = { error: "OnshapeBlockedError", reason: "limited" };
    const blocked = { error: "OnshapeBlockedError", reason: "blocked" };
    const onlyFirst = (error: typeof limited) => ({
      outcomes: [error, error],
      sent: [],
      pageLoads: 1,
    });
    // Onshape limits these with a 429 that names no time.
    const waiting = { ...limited, retryAfterSeconds: 60 };
    expect(seen.challengeReloads).toMatchObject({ outcomes: [blocked, blocked], sent: [] });
    expect(seen.challengeHangs).toEqual(onlyFirst(blocked));
    expect(seen.challengeHangsShown).toEqual({ visible: true });
    expect(seen.reloadsIntoChallenge).toEqual({
      outcomes: [blocked, blocked],
      sent: [READ],
      pageLoads: 2,
    });
    expect(seen.challengeShown).toEqual({ outcome: blocked, sent: [], visible: true });
    expect(seen.limitedSpec).toEqual(onlyFirst(waiting));
    expect(seen.challengedSpec).toEqual(onlyFirst(blocked));
    expect(seen.limitedScript).toEqual(onlyFirst(waiting));
    expect(seen.challengedScript).toEqual(onlyFirst(blocked));
  });

  it("does not call a page that moved a block", () => {
    expect(seen.missingSpec).toMatchObject({ outcomes: [notSent, notSent], sent: [] });
  });

  it("refuses to run once the page holds an API key", () => {
    expect(seen.savedKey).toEqual({ outcome: notSent, sent: [READ] });
    expect(seen.keyInUse).toEqual({ saved: null, outcome: notSent, sent: [READ] });
  });

  it("reports an unknown result, and never resends, when the page is lost during a write", () => {
    const recovered = {
      outcome: unknownResult,
      next: { status: 200, headers, body: { features: [] } },
      sent: [ADD, READ],
      // The old page may still hold the write.
      newPage: true,
    };
    expect(seen.navigatedDuringWrite).toEqual(recovered);
    expect(seen.closedDuringWrite).toEqual(recovered);
    expect(seen.reloadedDuringWrite).toEqual(recovered);
    expect(seen.crashedDuringWrite).toEqual(recovered);
    expect(seen.crashedWhileIdle).toEqual(read);
    expect(seen.writeTimedOut).toEqual(recovered);
  });

  it("reports an unknown result when the answer does not say what happened", () => {
    const continued = { first: unknownResult, second: read, sent: [ADD, READ] };
    expect(seen.connectionLost).toEqual(continued);
    expect(seen.serverError).toEqual(continued);
    expect(seen.unreadableAnswer).toEqual(continued);
  });

  it("does not follow a write that is redirected", () => {
    expect(seen.redirectedWrite).toEqual({
      first: unknownResult,
      second: read,
      sent: [ADD, READ],
    });
  });

  it("sends a call as it was when it was checked", () => {
    expect(seen.changedWhileWaiting).toEqual({
      outcome: read,
      sent: [READ, ADD],
      body: '{"name":"checked"}',
    });
  });

  it("returns Onshape's own refusals as answers", () => {
    expect(seen.rejected.first).toEqual({
      status: 400,
      headers,
      body: { message: "Bad expression" },
    });
    expect(seen.forbidden.first).toEqual({ status: 403, headers, body: { message: "No access" } });
    expect(seen.signedOut.first).toEqual({ error: "OnshapeSignedOutError" });
  });

  it("stops sending after a limit until the wait is over", () => {
    const limited = { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 90 };
    expect(seen.limitedWithTime).toEqual({
      first: limited,
      second: limited,
      sent: [ADD],
      afterWait: read,
    });
    const waiting = { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 60 };
    expect(seen.limitedWhileOthersWait).toEqual({
      outcomes: [waiting, waiting, waiting],
      sent: [ADD],
    });
    // Out of calls altogether, which no wait ends.
    expect(seen.limitedWithoutTime).toEqual({
      first: { error: "OnshapeBlockedError", reason: "limited" },
      second: { error: "OnshapeBlockedError", reason: "limited" },
      sent: [ADD],
    });
  });

  it("lets the user add and discard when only an allowance of its own ran out", () => {
    const limited = { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 60 };
    const others = [
      ADD,
      `DELETE /api/v17/documents/d/${"d".repeat(24)}/workspaces/${"a".repeat(24)}`,
    ];
    const expected = (call: string) => ({
      first: limited,
      second: limited,
      add: read,
      discard: read,
      sent: [call, ...others],
    });
    expect(seen.limitedFeatureScript).toEqual(expected(`POST ${STUDIO}/featurescript`));
    expect(seen.limitedFeatureList).toEqual(expected(READ));
    // Whichever feature it is, deleting one is the same endpoint.
    expect(seen.limitedFeatureDelete).toEqual({
      first: limited,
      second: limited,
      sent: [`DELETE ${STUDIO}/features/featureid/Fa`],
    });
  });

  it("stops sending after a block or a challenge", () => {
    const stopped = {
      first: { error: "OnshapeBlockedError", reason: "blocked" },
      second: { error: "OnshapeBlockedError", reason: "blocked" },
      sent: [ADD],
    };
    expect(seen.blocked).toMatchObject(stopped);
    expect(seen.challenged).toMatchObject(stopped);
    expect(seen.challengedFeatureScript).toMatchObject({
      ...stopped,
      sent: [`POST ${STUDIO}/featurescript`],
    });
  });

  it("sends one call at a time, in order", () => {
    expect(seen.concurrentCalls).toEqual({
      most: 1,
      bodies: ['{"name":"one"}', '{"name":"two"}', '{"name":"three"}'],
    });
  });

  it("holds the next call until a cancelled write is over", () => {
    expect(seen.cancelledWrite).toEqual({ whilePending: [ADD], sent: [ADD, READ] });
  });

  it("answers every call and opens nothing more once the sign-in ends", () => {
    expect(seen.signInEnds).toEqual({
      outcomes: [unknownResult, notSent, notSent],
      sent: [ADD],
      pageLoads: 1,
      windowOpen: false,
    });
    expect(seen.signInEndsWhileLoading).toEqual({ outcome: notSent, sent: [], windowOpen: false });
  });

  it("closes a hidden page after a short idle time and reopens it when needed", () => {
    expect(seen.idlePageCloses).toEqual({ open: [false, false, null], next: read, pageLoads: 2 });
  });

  it("keeps the page while the user has it open", () => {
    expect(seen.shownPageStays).toEqual({
      visible: true,
      next: read,
      visibleAfter: false,
      pageLoads: 2,
    });
  });

  it("finishes the write under way when the main window closes, and starts no other", () => {
    expect(seen.mainWindowCloses).toEqual({
      openDuringWrite: true,
      outcome: read,
      waiting: notSent,
      sent: [ADD],
      pageLoads: 1,
      openAfter: false,
    });
    expect(seen.mainWindowClosesWhileLoading).toEqual({
      outcome: notSent,
      sent: [],
      openAfter: false,
    });
  });

  it("closes a hidden page with the main window unless a write is under way", () => {
    expect(seen.mainWindowClosesDuringLastWrite).toEqual({ outcome: read, openAfter: false });
    expect(seen.mainWindowClosesWhileIdle).toEqual({ openBefore: true, openAfter: false });
    const closed = { outcome: notSent, sent: [], openAfter: false };
    expect(seen.mainWindowClosesWhileStarting).toEqual(closed);
    expect(seen.mainWindowClosesWhileLoadHangs).toEqual(closed);
    // The user is looking at this one, so it stays, and still nothing is sent.
    expect(seen.mainWindowClosesWhileStartingShown).toEqual({ ...closed, openAfter: true });
  });

  it("stays on its page when something tries to navigate it", () => {
    expect(seen.navigatedWhileIdle).toEqual({
      next: read,
      url: "https://cad.onshape.com/glassworks/explorer/",
      pageLoads: 1,
    });
  });
});
