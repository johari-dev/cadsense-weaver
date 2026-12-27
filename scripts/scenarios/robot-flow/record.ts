// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- a disposable Xvfb display and the clock of the recording
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

/** Only run on the dedicated virtual display created for the desktop scenario. */
export async function record(out: string) {
  const display = process.env.DISPLAY;
  if (!display || !/^:[1-9]\d+$/.test(display)) throw new Error("Use xvfb-run for the recording.");
  const movie = NodePath.join(out, "window.mp4");
  const processVideo = NodeChildProcess.spawn(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostats",
      "-stats_period",
      "0.08",
      "-progress",
      "pipe:1",
      "-f",
      "x11grab",
      "-probesize",
      "32",
      "-framerate",
      "12",
      "-i",
      display,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-threads",
      "2",
      "-crf",
      "20",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-n",
      movie,
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const first = Promise.withResolvers<number>();
  const ended = new Promise<void>((resolve, reject) => {
    processVideo.once("error", reject);
    processVideo.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`)),
    );
  });
  void ended.then(() => first.reject(new Error("No recording")), first.reject);
  processVideo.stdout.on("data", (data: Buffer) => {
    if (/frame=\s*[1-9]/.test(data.toString())) first.resolve(Date.now());
  });
  const deadline = setTimeout(() => first.reject(new Error("No frames from Xvfb")), 15_000);
  try {
    return {
      startedAt: await first.promise,
      stop: async () => {
        processVideo.stdin.end("q\n");
        await ended;
      },
    };
  } catch (error) {
    processVideo.kill();
    throw error;
  } finally {
    clearTimeout(deadline);
  }
}
