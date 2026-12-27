// oxlint-disable effecttsgo/node-builtin-import -- decode the recording after the app is done
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const width = 360;
const height = 225;
const length = width * height;
const decode = (file: string) => [
  "-loglevel",
  "error",
  "-threads",
  "2",
  "-i",
  file,
  "-vf",
  `scale=${width}:${height}`,
  "-pix_fmt",
  "gray",
  "-f",
  "rawvideo",
  "pipe:1",
];

interface Event {
  event: string;
  ms: number;
  bounds?: [number, number, number, number];
  workspaceMs?: number;
  budgetMs?: number;
}

/** Detect a blank compositor frame even when the worker still reports a good model.
 * The inspector can move the canvas. Match the fixed chassis at each observed center,
 * then check the pixels that only the extension occupies, relative to that center.
 */
export async function checkFrames(out: string, quickReturn: boolean) {
  const events = NodeFS.readFileSync(NodePath.join(out, "events.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Event);
  const time = (event: string) => events.find((e) => e.event === event)!.ms;
  // Give the compositor and recording three seconds beyond the worker deadline.
  // Both clocks start at the first workspace request, even when Send opens another.
  const pixelBudget = (event: string) => {
    const picture = events.find((e) => e.event === event);
    if (picture?.workspaceMs === undefined || picture.budgetMs === undefined)
      throw new Error(`Missing timing for ${event}`);
    return { workspaceMs: picture.workspaceMs, budgetMs: picture.budgetMs + 3000 };
  };
  const raise = pixelBudget("picture");
  const restore = pixelBudget("return-picture");
  const centers = new Set<number>();
  const at = (event: string) => {
    const [x, y, w, h] =
      events.findLast((e) => e.ms <= time(event) && e.bounds?.length)?.bounds ?? [];
    if (x === undefined || y === undefined || w === undefined || h === undefined)
      throw new Error("Missing canvas bounds");
    const center = Math.round((y + h / 2) / 4) * width + Math.round((x + w / 2) / 4);
    centers.add(center);
    return center;
  };
  const before = at("finished");
  const initial = at("base");
  const tall = quickReturn ? "refreshed" : "exact";
  const after = at(tall);
  for (const { bounds } of events) {
    if (!bounds?.length) continue;
    const [x, y, w, h] = bounds;
    centers.add(Math.round((y + h / 2) / 4) * width + Math.round((x + w / 2) / 4));
  }
  const first = NodeChildProcess.execFileSync("ffmpeg", decode(NodePath.join(out, "base.png")));
  // After fitting the taller model, the view stays there for the second edit.
  const base = NodeChildProcess.execFileSync("ffmpeg", decode(NodePath.join(out, "finished.png")));
  const raised = NodeChildProcess.execFileSync("ffmpeg", decode(NodePath.join(out, tall + ".png")));
  // A picked plate is blue. Exclude it and the inspector text from the extension mask.
  const picked = quickReturn
    ? NodeChildProcess.execFileSync("ffmpeg", decode(NodePath.join(out, "return-refreshed.png")))
    : base;
  const pickedAt = quickReturn ? at("return-refreshed") : before;
  const original: number[] = [];
  const fixed: number[] = [];
  const extra: number[] = [];
  for (let y = -94; y < 94; y++)
    for (let x = -27; x < 27; x++) {
      const i = y * width + x;
      if (first[initial + i]! > 90 && raised[after + i]! < 40) original.push(i);
      if (raised[after + i]! < 90) continue;
      if (base[before + i]! > 90) fixed.push(i);
      if (base[before + i]! < 40 && picked[pickedAt + i]! < 40 && y < 0) extra.push(i);
    }
  if (fixed.length < 100 || extra.length < 20)
    throw new Error("The edit was not clearly visible in the recording references");
  const score = (frame: Buffer, offsets: number[], center: number) =>
    offsets.reduce((n, i) => n + Number(frame[center + i]! > 50), 0) / offsets.length;
  const classify = (frame: Buffer, center: number) => {
    const chassis = score(frame, fixed, center);
    const extension = score(frame, extra, center);
    const state = chassis < 0.25 ? "missing" : extension > 0.4 ? "raised" : "original";
    return { state, chassis, extension };
  };
  const reopened = classify(
    NodeChildProcess.execFileSync("ffmpeg", decode(NodePath.join(out, "reopened.png"))),
    at("reopened"),
  );
  const start = time("Enter"),
    sent = time(quickReturn ? "refreshed" : "Send"),
    manual = time("return-Enter"),
    // A quick Send starts while the raised lift is still on screen.
    returned = time(quickReturn ? "return-refreshed" : "return-Send"),
    end = time(quickReturn ? "finished" : "return-refreshed");
  const child = NodeChildProcess.spawn("ffmpeg", decode(NodePath.join(out, "window.mp4")), {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", resolve);
  });
  let buffered = Buffer.alloc(0);
  let frames = 0;
  const trace: string[] = [];
  let previous = "";
  let failure = "";
  const late: string[] = [];
  let seenRaised = false;
  let seenReturn = false;
  for await (const chunk of child.stdout) {
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= length) {
      const frame = buffered.subarray(0, length);
      buffered = buffered.subarray(length);
      const ms = Math.round((frames++ * 1000) / 12);
      if (ms < start || ms > end) continue;
      let best = classify(frame, before);
      for (const center of centers) {
        const candidate = classify(frame, center);
        if (candidate.chassis > best.chassis) best = candidate;
      }
      // The initial camera can differ from the one fitted to the raised tower.
      const initialMatch =
        !seenRaised && original.length > 50 && score(frame, original, initial) > 0.7;
      const state = initialMatch ? "original" : best.state;
      let timing;
      if (ms < manual && state === "raised" && !seenRaised) {
        seenRaised = true;
        timing = raise;
      }
      if (ms >= manual && state === "original" && !seenReturn) {
        seenReturn = true;
        timing = restore;
      }
      if (state !== previous) {
        if (timing && ms > timing.workspaceMs + timing.budgetMs)
          late.push(
            `First ${state} frame took ${ms - timing.workspaceMs} ms after the workspace request (limit ${timing.budgetMs} ms)`,
          );
        trace.push(JSON.stringify({ ms, ...best, state, ...timing }));
        previous = state;
      }
      if (
        state === "missing" ||
        ((seenRaised || ms >= sent) && ms < manual && state !== "raised") ||
        ((seenReturn || ms >= returned) && state !== "original")
      )
        failure ||= `Unexpected ${state} frame at ${ms} ms`;
    }
  }
  const code = await exit;
  trace.push(JSON.stringify({ ms: time("reopened"), event: "reopened", ...reopened }));
  NodeFS.writeFileSync(NodePath.join(out, "frames.jsonl"), trace.join("\n") + "\n");
  if (code !== 0 || (frames * 1000) / 12 < end)
    throw new Error("The recording ended before the last refresh");
  if (failure || late.length) throw new Error([failure, ...late].filter(Boolean).join(", "));
  if (!seenRaised || !seenReturn || reopened.state !== "original" || reopened.chassis < 0.8)
    throw new Error("The recording or reopened picture did not show the expected robot");
}
