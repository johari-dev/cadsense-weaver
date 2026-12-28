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
      "-tune",
      "zerolatency",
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
  let next = Promise.withResolvers<number>();
  const ended = new Promise<void>((resolve, reject) => {
    processVideo.once("error", reject);
    processVideo.once("exit", (code) =>
      code === 0 ? resolve() : reject(new Error(`ffmpeg exited with ${code}`)),
    );
  });
  const recordedFrame = async () => {
    const deadline = setTimeout(() => next.reject(new Error("No frames from Xvfb")), 15_000);
    try {
      return await Promise.race([
        next.promise,
        ended.then(() => {
          throw new Error("Recording ended");
        }),
      ]);
    } finally {
      clearTimeout(deadline);
    }
  };
  processVideo.stdout.on("data", (data: Buffer) => {
    if (!/frame=\s*[1-9]/.test(data.toString())) return;
    next.resolve(Date.now());
    next = Promise.withResolvers<number>();
  });

  try {
    return {
      startedAt: await recordedFrame(),
      recordedFrame: async () => {
        await recordedFrame();
      },
      stop: async () => {
        processVideo.stdin.end("q\n");
        await ended;
      },
    };
  } catch (error) {
    processVideo.kill();
    throw error;
  }
}
