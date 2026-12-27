// oxlint-disable effecttsgo/node-builtin-import -- starts Electron processes and prepares their folders
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

// @ts-expect-error -- a build script without types
import { ensureElectronRuntime } from "../../scripts/ensure-electron-runtime.mjs";
import type { Observed } from "./testing/harness.ts";

// Each run is a real Electron with the real modules, a local TLS stand-in for cad.onshape.com, and a
// server process. They guard against a preview tab reaching the profile, unlisted calls, answers and
// writes passing for another user's, a write sent twice or wrongly called unsent, and a saved sign-in
// that is readable, outlives its session, or is lost while offline.

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const folders: Array<string> = [];
const logs: Array<string> = [];

/**
 * A free port that systems do not hand out by themselves (Linux starts at 32768, macOS at 49152), since
 * a busy one would soon give it to someone else. Electron listens on it only a moment later.
 */
const freePort = async (): Promise<number> => {
  const port = NodeCrypto.randomInt(20_000, 32_000);
  const isFree = await new Promise<boolean>((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" ? resolve(false) : reject(error),
    );
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
  return isFree ? port : freePort();
};

/** A user's computer: one browser profile, and one Onshape that remembers its sign-ins. */
const makeComputer = async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "onshape-host-"));
  folders.push(folder);
  const [key, cert] = [NodePath.join(folder, "key.pem"), NodePath.join(folder, "cert.pem")];
  await run("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "2",
    "-subj",
    "/CN=cad.onshape.com",
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  /** Starts the app, plays the scenarios in order, and quits it. */
  return async <Name extends keyof Observed>(
    scenarios: ReadonlyArray<Name>,
    args: ReadonlyArray<string> = [],
  ): Promise<Pick<Observed, Name>> => {
    const port = await freePort();
    const output = NodePath.join(folder, "observed.json");
    const { stdout, stderr } = await run(
      ensureElectronRuntime(),
      [
        // CI machines have no display and do not allow the Chromium sandbox's user namespaces.
        "--ozone-platform=headless",
        "--no-sandbox",
        "--disable-gpu",
        `--user-data-dir=${NodePath.join(folder, "profile")}`,
        // Every host is the stand-in, so nothing can reach the network.
        `--host-resolver-rules=MAP * 127.0.0.1:${port}`,
        "--ignore-certificate-errors",
        NodePath.join(import.meta.dirname, "testing/harness.ts"),
        `--folder=${folder}`,
        `--port=${port}`,
        `--output=${output}`,
        `--scenario=${scenarios.join(",")}`,
        ...args,
      ],
      { maxBuffer: 64 * 1024 * 1024 },
    );
    const observed = JSON.parse(NodeFS.readFileSync(output, "utf8"));
    logs.push(stdout, stderr, observed.serverOutput);
    return observed;
  };
};

const notSent = { error: "OnshapeUnavailableError", maybeSent: false };
const maybeSent = { error: "OnshapeUnavailableError", maybeSent: true };
const signedOut = { error: "OnshapeSignedOutError" };
const ada = { _tag: "signed-in", accountId: "1".repeat(24), name: "ada" };
const bob = { _tag: "signed-in", accountId: "2".repeat(24), name: "bob" };
const done = expect.objectContaining({ status: 200 });
/** After its page was open, the app asks Onshape who is signed in, at a time of its own. */
const isOtherRequest = ({ url }: { readonly url: string }) => url !== "/api/v17/users/sessioninfo";
const answeredFor = (by: string) =>
  expect.objectContaining({ status: 200, body: expect.objectContaining({ by }) });
/**
 * The same inside `toMatchObject`, which needs no matchers. With one that matched, Vitest prints only
 * "Maximum call stack size exceeded" for whatever else differs.
 */
const answerFor = (by: string) => ({ status: 200, body: { by } });

afterAll(() => {
  for (const folder of folders) NodeFS.rmSync(folder, { recursive: true, force: true });
});

// oxlint-disable-next-line t3code/no-global-process-runtime -- decides what to run, outside any Effect
const platform = NodeOS.platform();

// The stand-in needs a certificate, and Windows has no openssl to make one.
describe.skipIf(platform === "win32")("Onshape profile and calls", () => {
  let seen: Pick<
    Observed,
    | "signInAndRead"
    | "refusedCalls"
    | "evaluate"
    | "studioLists"
    | "largeBody"
    | "isolation"
    | "answers"
  >;
  let later: Pick<
    Observed,
    "restart" | "accountChanges" | "offlineStart" | "checks" | "signOut" | "startSignedOut"
  >;
  let keeper: Pick<
    Observed,
    | "valueReplaced"
    | "quitDuringSave"
    | "crash"
    | "savesThatLose"
    | "startSignedOut"
    | "asksOnce"
    | "idle"
  > & {
    readonly afterQuit: Observed["stillSignedIn"];
    readonly afterQuitDuringSave: Observed["stillSignedIn"];
    readonly afterCrash: Observed["stillSignedIn"];
  };
  let withoutKeyring: Pick<Observed, "noKeyring" | "apply" | "applyTurns">;
  let shared: Pick<Observed, "twoChecks" | "otherUser" | "accountSwitch" | "challenged">;
  let atFirewall: Pick<Observed, "passesChallengeOnPage" | "staysAtChallenge">;
  let switchedAndClosed: Observed["accountSwitch"];

  // oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- starts Electron and a server twenty times
  beforeAll(async () => {
    const [computer, bare, family, kept, resting, challenged] = await Promise.all([
      makeComputer(),
      makeComputer(),
      makeComputer(),
      makeComputer(),
      makeComputer(),
      makeComputer(),
    ]);
    // Each call after the first on a computer is the same one after quitting and starting the app again.
    const runShared = async () => {
      await family(["signInAndRead"]);
      return {
        ...(await family(["twoChecks"])),
        ...(await family(["otherUser"])),
        ...(await family(["accountSwitch"])),
        // That ended the sign-in, so this starts signed out, and signs in as ada.
        ...(await family(["challenged"])),
      };
    };
    const runKept = async () => {
      const { valueReplaced } = await kept(["valueReplaced"]);
      const quit = await kept(["stillSignedIn", "quitDuringSave"], ["--old-values=refused"]);
      const crashed = await kept(
        ["stillSignedIn", "crash"],
        ["--old-values=refused", "--refresh-saved-every=200", "--crash=yes"],
      );
      const lost = await kept(["stillSignedIn", "savesThatLose"], ["--refresh-saved-every=200"]);
      return {
        valueReplaced,
        afterQuit: quit.stillSignedIn,
        quitDuringSave: quit.quitDuringSave,
        afterQuitDuringSave: crashed.stillSignedIn,
        crash: crashed.crash,
        afterCrash: lost.stillSignedIn,
        savesThatLose: lost.savesThatLose,
        ...(await kept(["startSignedOut", "asksOnce"])),
        ...(await resting(["idle"], ["--refresh-saved-every=100", "--ask-when-quiet-for=900"])),
      };
    };
    [seen, withoutKeyring, shared, keeper, atFirewall] = await Promise.all([
      computer([
        "signInAndRead",
        "refusedCalls",
        "evaluate",
        "studioLists",
        "largeBody",
        "isolation",
        // Last, since it makes the app stop calling.
        "answers",
      ]),
      bare(["noKeyring", "apply", "applyTurns"], ["--keyring=none", "--password-store=basic"]),
      runShared(),
      runKept(),
      challenged(["signInAndRead", "passesChallengeOnPage", "staysAtChallenge"]),
    ]);
    // Signed in as ada from here on, so first back to bob.
    await family(["otherUser"]);
    switchedAndClosed = (await family(["accountSwitch"], ["--close=yes"])).accountSwitch;
    later = {
      ...(await computer(["restart", "accountChanges"])),
      ...(await computer(["offlineStart", "checks"])),
      ...(await computer(["signOut"])),
      ...(await computer(["startSignedOut"])),
    };
  }, 240_000);

  describe("isolation", () => {
    it("gives a preview tab's debugger nothing outside its own tab", () => {
      expect(seen.isolation.secretsLearned).toEqual([]);
      expect(seen.isolation.victim).toBe("https://cad.onshape.com/private-page");
      // What still works acts on the tab itself, or answers from the relay without asking Chromium.
      const own = ["Storage.getCookies", "Network.getAllCookies", "Network.getCookies"];
      const relayed = [
        "Target.getTargets",
        "Target.getTargetInfo",
        "Target.attachToBrowserTarget",
        "Target.setDiscoverTargets",
        "Target.getBrowserContexts",
        "Browser.setDownloadBehavior",
      ];
      const allowed = (sessions: ReadonlyArray<string>, methods: ReadonlyArray<string>) =>
        sessions.flatMap((session) =>
          [...methods, "Target.setAutoAttach"].map((method) => `${session} ${method}`),
        );
      expect(seen.isolation.worked.toSorted()).toEqual(
        [
          ...allowed(["root", "browser"], relayed),
          ...allowed(["page", "extraPage", "frame"], own),
        ].toSorted(),
      );
    });

    it("keeps the tab off Chromium's own pages, which show every profile", () => {
      expect(seen.isolation.internalPages).toEqual([]);
      expect(seen.isolation.visits).toBe(3);
      // The PDF viewer cannot take a tab or popup there either, but still follows links to the web.
      expect(seen.isolation.fromPdf).toEqual({
        internal: Array.from({ length: 3 }, () => "chrome-error://chromewebdata/"),
        web: ["https://other.example/linked", "https://other.example/moved"],
      });
    });

    it("never loads such a page, however the tab is sent there", () => {
      expect(seen.isolation.forced).toEqual({
        ranOnPage: false,
        inHistory: 0,
        atOtherSite: 0,
      });
    });

    it("still opens DevTools for a tab, but not in it", () => {
      expect(seen.isolation.devTools).toEqual({
        opens: true,
        inTab: "chrome-error://chromewebdata/",
      });
    });

    it("tells the agent about a crashed page without failing itself", () => {
      expect(seen.isolation.crash).toEqual({ heard: true, uncaught: [] });
    });

    it("keeps webviews and preview settings out of the profile", () => {
      expect(seen.isolation).toMatchObject({
        partitionIsKnown: true,
        previewPartition: false,
        guest: { outcome: 0, sent: [] },
        tabSentCookie: false,
        stillSignedIn: true,
      });
    });

    it("leaves an ordinary tab and its cross-site frames working", () => {
      expect(seen.isolation.normalTab).toEqual({ page: 2, frame: "other.example" });
    });
  });

  describe("reads", () => {
    it("sends a listed read with the profile's sign-in and an encoded query", () => {
      const { outcome, sent } = seen.signInAndRead.ordinary;
      expect(outcome).toMatchObject({
        status: 200,
        headers: { "x-api-version": "v17" },
        body: { by: "ada" },
      });
      expect(sent.filter(isOtherRequest)).toEqual([
        {
          method: "GET",
          host: "cad.onshape.com",
          url: expect.stringMatching(/features\?a%26b=c%2F\.\.%2Fd%3F%23$/),
          signedIn: true,
        },
      ]);
    });

    it("sends nothing that is not on the list, whoever asks", () => {
      const { raw, paths, methods, postElsewhere, apply, wrongAccount, sent } = seen.refusedCalls;
      expect(sent.filter(isOtherRequest)).toEqual([]);
      for (const event of raw) {
        expect(event).toMatchObject({
          type: "error",
          error: { _tag: "OnshapeUnavailableError", maybeSent: false },
        });
      }
      for (const answer of [...paths, ...methods, ...postElsewhere, apply]) {
        expect(answer).toEqual(notSent);
      }
      expect(wrongAccount).toEqual({
        error: "OnshapeWrongAccountError",
        expected: bob.accountId,
        actual: ada.accountId,
      });
    });

    it("evaluates FeatureScript as Onshape's pages do, and survives its refusal", () => {
      expect(seen.evaluate).toMatchObject({
        answer: { status: 200, body: { result: 1 } },
        received: { type: "application/json", token: "x" },
        refused: maybeSent,
        next: { status: 200 },
        saved: true,
      });
    });

    it("turns Onshape's answers into the contract's answers and errors", () => {
      const versionError = { error: "OnshapeVersionMismatchError", expected: "v17" };
      expect(seen.answers).toMatchObject({
        forbidden: { status: 403, body: { message: "No access" } },
        missing: { status: 404 },
        badRequestPage: { status: 400 },
        serverError: { ...maybeSent, answer: "failed" },
        otherVersion: { ...versionError, actual: "v18" },
        noVersion: { ...versionError, actual: "unknown" },
        brokenJson: maybeSent,
        cutOff: maybeSent,
      });
    });

    it("never follows a redirect", () => {
      expect(seen.answers["redirectElsewhere"]).toEqual({ ...maybeSent, sent: 1 });
      expect(seen.answers["redirectWithin"]).toEqual({ ...maybeSent, sent: 1 });
    });

    it("stops after a limit or a block", () => {
      const limited = { error: "OnshapeBlockedError", reason: "limited" };
      const blocked = { error: "OnshapeBlockedError", reason: "blocked" };
      expect(seen.answers).toMatchObject({
        lastOfEndpoint: { status: 200 },
        afterLastOfEndpoint: { ...limited, sent: 0 },
        otherEndpoint: { status: 200 },
        limited: { ...limited, retryAfterSeconds: 1 },
        whileLimited: { outcome: limited, sent: [] },
        otherWhileLimited: { status: 200 },
        afterLimit: { status: 200 },
        outOfCalls: limited,
        whileOutOfCalls: { outcome: limited, sent: [] },
        challenged: blocked,
        whileBlocked: { outcome: blocked, sent: [] },
        afterUserActed: { status: 200 },
      });
    });

    it("counts an endpoint as used up on an error answer too, and drops a huge refusal's text", () => {
      const limited = { error: "OnshapeBlockedError", reason: "limited" };
      expect(later.checks.usedUp).toMatchObject([maybeSent, { outcome: limited, sent: [] }]);
      expect(later.checks.hugeRefusal).toEqual({ status: 404, headers: expect.anything() });
    });

    it("leaves a slot for the workspace while two groups of studio lists overlap", () => {
      expect(seen.studioLists.peak).toBe(3);
      expect(seen.studioLists.unrelated).toEqual(done);
      expect(seen.studioLists.answers).toEqual([done, done, done, done, done]);
    });

    it("passes large and binary bodies through unchanged without holding up other calls", () => {
      expect(seen.largeBody).toMatchObject({
        intact: true,
        order: ["small", "large"],
        tooLarge: { error: "OnshapeTooLargeError", limitBytes: 64 * 1024 * 1024 },
        unparsed: {
          json: true,
          longBytes: 142 * 1024 * 1024 + 2,
          keys: ["status", "headers", "bytes"],
          accept: "model/gltf-binary",
          binary: true,
          refused: { status: 404, body: { message: "No model" } },
        },
      });
    });
  });

  describe("applying changes", () => {
    it("sends a write as the signed-in user, and nothing that is not on the list", () => {
      expect(withoutKeyring.apply.first).toMatchObject({
        answer: answerFor("ada"),
        writes: [{ method: "POST", signedIn: true }],
      });
      expect(withoutKeyring.apply.refused).toEqual({
        answers: [expect.objectContaining({ error: "OnshapeWrongAccountError" }), notSent],
        writes: [],
      });
    });

    it("ends with the sign-in: says which writes may have landed, and sends no more", () => {
      expect(withoutKeyring.apply.cutOff).toEqual({
        running: maybeSent,
        waiting: notSent,
        pagesBefore: 1,
        pagesAfter: 0,
      });
      expect(withoutKeyring.apply.writesSentWhileCutOff).toBe(1);
      expect(withoutKeyring.apply.next).toEqual(answeredFor("bob"));
    });

    it("sends each of two first writes once, through one page", () => {
      expect(withoutKeyring.applyTurns.together).toEqual({
        answers: [done, done],
        landed: ["ada one", "ada two"],
        pages: 1,
      });
    });

    it("does not send a waiting write once the user or Onshape's answer to another call changed", () => {
      const { switched, stopped, stoppedWhileLoading } = withoutKeyring.applyTurns;
      expect(switched).toEqual({
        running: maybeSent,
        waiting: signedOut,
        landed: ["ada running"],
        askedAfterEnd: 0,
      });
      const limited = { error: "OnshapeBlockedError", reason: "limited" };
      expect(stoppedWhileLoading).toEqual({ waiting: limited, landed: [] });
      expect(stopped).toEqual({
        refusal: limited,
        running: done,
        waiting: limited,
        landed: ["ada running"],
      });
    });

    it("says whether a write may have landed when the user cannot be confirmed", () => {
      expect(withoutKeyring.applyTurns.unconfirmed).toEqual({
        before: { ...notSent, answer: "failed" },
        after: { ...maybeSent, answer: "failed" },
        unreadable: { ...notSent, answer: "unreadable" },
        refused: { ...notSent, answer: "failed" },
        tooLargeAfter: { ...maybeSent, answer: "unreadable" },
        landed: ["after"],
      });
    });

    it("lets writes and reads through again once the user has looked at Onshape", () => {
      const limited = { error: "OnshapeBlockedError", reason: "limited" };
      expect(withoutKeyring.applyTurns.stoppedByWrite).toEqual({
        answers: [limited, limited, limited, limited],
        afterLooking: [done, done],
        landed: ["ada running", "ada again"],
      });
    });

    it("still discards and reads when other endpoints are limited", () => {
      expect(withoutKeyring.applyTurns.limited).toEqual({
        script: { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 60 },
        add: { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 1 },
        discard: answeredFor("ada"),
        read: answeredFor("ada"),
      });
    });

    it("holds back the same list on both routes when one is limited", () => {
      expect(withoutKeyring.applyTurns.sameEndpoint).toEqual({
        outcome: { error: "OnshapeBlockedError", reason: "limited", retryAfterSeconds: 1 },
        landed: [],
      });
    });

    it("tells an oversized answer to a write from one to a read", () => {
      expect(withoutKeyring.applyTurns.tooLarge).toMatchObject({
        write: {
          type: "error",
          error: { _tag: "OnshapeUnavailableError", maybeSent: true, answer: "unreadable" },
        },
        read: { type: "error", error: { _tag: "OnshapeTooLargeError" } },
      });
    });

    it("lets the server stop during a write, drops what waited, and keeps the next in turn", () => {
      expect(withoutKeyring.applyTurns.serverGone).toEqual({
        outcome: "stopped",
        whileRunning: ["ada running"],
        next: done,
        landed: ["ada running", "ada next"],
      });
      // Onshape's answer to a write still counts when its server is gone.
      expect(withoutKeyring.applyTurns.stoppedAfterServer).toEqual({
        error: "OnshapeBlockedError",
        reason: "limited",
      });
    });
  });

  describe("sign-in", () => {
    it("signs in on Onshape's page, which cannot leave Onshape", () => {
      const { before, confined, after, reopened } = seen.signInAndRead;
      expect(before).toEqual({ sessions: [{ _tag: "signed-out" }], read: signedOut });
      expect(confined).toMatchObject({
        popup: true,
        permission: "denied",
        leaves: { outcome: "https://cad.onshape.com/signin" },
      });
      expect(confined.leaves.sent.filter(({ host }) => host !== "cad.onshape.com")).toEqual([]);
      expect(after).toMatchObject({
        signedIn: true,
        windows: 0,
        sessions: [{ _tag: "signed-out" }, ada],
      });
      expect(reopened).toBe(true);
    });

    it("saves only the sign-in cookie, for this user alone, and not after every answer", () => {
      const { after, savedOnce } = seen.signInAndRead;
      expect(after.cookies).toEqual(["XSRF-TOKEN", "_u", "on"]);
      expect(after.savedCookie).toEqual({
        value: expect.stringMatching(/^secret/),
        domain: ".onshape.com",
      });
      expect(after.savedMode).toBe(0o600);
      expect(savedOnce).toBe(true);
    });

    // Only Linux can be without a system key.
    it.skipIf(platform !== "linux")("saves nothing when the system has no real encryption", () => {
      expect(withoutKeyring.noKeyring).toMatchObject({
        backend: "basic_text",
        signedIn: true,
        saved: false,
        read: answerFor("ada"),
        savedLater: false,
      });
    });

    it("stays signed in after the app restarts, and after its server does", () => {
      expect(later.restart).toMatchObject({
        first: { outcome: answerFor("ada") },
        sessions: [ada],
        newServer: { sessions: [ada], read: answerFor("ada") },
        saved: true,
      });
      // A server that is being stopped may still notice that the desktop app is gone and say so.
      expect(["disconnected", maybeSent]).toContainEqual(later.restart.newServer.abandoned);
    });

    it("asks only once who signed in, so that nothing replaces the value it saved", () => {
      const once = { questions: 1, newest: true };
      expect(keeper.asksOnce).toEqual({ appCloses: once, userCloses: once });
    });

    it("saves the newest value when it quits, so that the user stays signed in", () => {
      const { valueReplaced, afterQuit, quitDuringSave, afterQuitDuringSave } = keeper;
      const stillAda = {
        read: answeredFor("ada"),
        sessions: [ada],
        cookieNames: ["domain", "value"],
      };
      // Saving asks Onshape for nothing, and keeps the older copy when it cannot replace it.
      expect(valueReplaced).toEqual({
        requests: 5,
        before: false,
        keyGone: { saved: true, newest: false },
      });
      expect(afterQuit).toEqual(stillAda);
      expect(quitDuringSave).toEqual({ newest: false });
      expect(afterQuitDuringSave).toEqual(stillAda);
    });

    it("keeps the last regular save through a crash", () => {
      expect(keeper.crash).toEqual({ intact: true, newest: false });
      expect(keeper.afterCrash).toMatchObject({ read: answerFor("ada"), sessions: [ada] });
    });

    it("asks now and then who is signed in while nothing else reaches Onshape", () => {
      const { questions, whileAsking, sessions, next } = keeper.idle;
      // Three seconds each, with a question after 900 ms without a new cookie. The app looks 30 times.
      for (const count of [questions.afterSignIn, questions.again, next.questions]) {
        expect(count).toBeGreaterThanOrEqual(1);
        expect(count).toBeLessThanOrEqual(6);
      }
      expect(questions).toMatchObject({ signedOut: 0, busy: 0, limited: 0, afterEnd: 0 });
      expect(whileAsking).toMatchObject({ answer: answerFor("ada"), prompt: true });
      // An answer that says nothing about the sign-in changes nothing, and is asked for again.
      expect(questions.failing).toBeGreaterThanOrEqual(2);
      expect(sessions).toEqual([{ _tag: "signed-out" }, ada]);
    });

    it("notices by itself that the sign-in has ended, and leaves room for the next", () => {
      const { limit, ended, next } = keeper.idle;
      expect(limit).toMatchObject({ error: "OnshapeBlockedError" });
      expect(ended).toEqual([{ _tag: "signed-out" }, ada, { _tag: "signed-out", ended: true }]);
      expect(next.signedIn).toBe(true);
    });

    it("saves nothing once the user has switched accounts or signed out", () => {
      expect(keeper.savesThatLose).toEqual({
        switched: { bobSaved: false, read: signedOut, saved: false },
        savedAfterSignOut: false,
        whenStuck: { before: true, soon: false, after: false },
      });
      expect(keeper.startSignedOut).toEqual({
        sessions: [{ _tag: "signed-out" }],
        answer: signedOut,
        requests: 0,
      });
    });

    it("ends when Onshape rejects it, and keeps old answers away from the next user", () => {
      expect(later.accountChanges).toMatchObject({
        ended: signedOut,
        afterEnd: {
          sessions: [ada, { _tag: "signed-out", ended: true }],
          saved: false,
          cookies: false,
          next: { outcome: signedOut, sent: [] },
        },
        signedIn: true,
        late: { refusal: signedOut, answer: maybeSent },
        bob: answerFor("bob"),
        ada: { error: "OnshapeWrongAccountError" },
        sessions: [ada, { _tag: "signed-out", ended: true }, bob],
        saved: true,
      });
    });

    it("keeps the saved sign-in as it was while offline, and uses it once back online", () => {
      expect(later.offlineStart).toMatchObject({
        sessionsWhileOffline: [{ _tag: "signed-out" }],
        offline: notSent,
        signedIn: true,
        online: answerFor("bob"),
        sessions: [{ _tag: "signed-out" }, bob],
        savedAgain: true,
      });
    });

    it("asks again who signed in when the user returns to the page after a challenge", () => {
      const noticed = { meanwhile: signedOut, openedAgain: true, signedIn: true };
      // Also when Onshape's refusal arrives only after the user is back.
      expect(shared.challenged).toEqual({ stopped: noticed, waiting: noticed });
    });

    it("goes on once the user moves on from a challenge that also met the app's question", () => {
      const { blocked, meanwhile, sent, after, stillSignedIn } = atFirewall.passesChallengeOnPage;
      expect(blocked).toMatchObject({ error: "OnshapeBlockedError" });
      expect(meanwhile).toMatchObject({ outcome: { error: "OnshapeBlockedError" }, sent: [] });
      // One question, about who is signed in, and no other call before its answer.
      const api = sent.filter(({ url }) => url.startsWith("/api/"));
      expect(api).toMatchObject([{ url: "/api/v17/users/sessioninfo" }]);
      expect({ after, stillSignedIn }).toEqual({ after: answeredFor("ada"), stillSignedIn: true });
    });

    it("asks during a challenge only when the page moves on, and only a few times", () => {
      const { asked, shortestGap } = atFirewall.staysAtChallenge;
      expect(asked).toEqual({
        atFirst: 1,
        withoutMoving: 1,
        whileMoving: 6,
        openedAgain: 7,
        openedAgainAtOnce: 8,
        closed: 8,
        outOfCalls: 9,
        outOfCallsAndMoved: 9,
      });
      expect(shortestGap).toBeGreaterThanOrEqual(2_900);
    });

    it("believes the check that succeeds when two run at once", () => {
      expect(shared.twoChecks).toEqual({ read: answeredFor("ada"), sessions: [ada] });
    });

    it("saves a new user's sign-in over one that could not be confirmed", () => {
      expect(shared.otherUser).toMatchObject({ signedIn: true, read: answerFor("bob") });
      // The next start.
      expect(shared.accountSwitch.before).toEqual(answeredFor("bob"));
    });

    it("notices a change of account on Onshape's own page before answering", () => {
      expect(shared.accountSwitch.after).toEqual(signedOut);
      // Also when the page was closed before the read.
      expect(switchedAndClosed).toEqual({ before: answeredFor("bob"), after: signedOut });
    });

    it("keeps the sign-in when Onshape's answer about it makes no sense", () => {
      expect(later.checks.confused).toMatchObject({
        read: maybeSent,
        next: answerFor("bob"),
        saved: true,
        sessions: [{ _tag: "signed-out" }, bob],
      });
    });

    it("removes everything on sign-out, also after a restart", () => {
      expect(later.signOut).toEqual({
        prompt: true,
        refused: expect.objectContaining({ error: expect.any(String) }),
        saved: false,
        cookies: [],
        pageOpen: false,
        read: signedOut,
        sessions: [bob, { _tag: "signed-out" }],
      });
      expect(later.startSignedOut).toEqual({
        sessions: [{ _tag: "signed-out" }],
        answer: signedOut,
        requests: 0,
      });
    });

    it("never writes the cookie to disk itself", () => {
      const files = folders.flatMap((folder) =>
        NodeFS.readdirSync(NodePath.join(folder, "profile"), {
          recursive: true,
          withFileTypes: true,
        })
          .filter((entry) => entry.isFile())
          .map((entry) => NodePath.join(entry.parentPath, entry.name)),
      );
      expect(files.length).toBeGreaterThan(10);
      expect(files.filter((file) => NodeFS.readFileSync(file).includes("secret"))).toEqual([]);
    });

    it("keeps the cookie and the user's email out of the logs", () => {
      expect(logs.join("\n")).toContain("Onshape call failed");
      expect(logs.join("\n")).not.toMatch(/secret|private@example\.com/);
    });
  });
});
