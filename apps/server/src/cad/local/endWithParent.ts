import * as NodeWorkerThreads from "node:worker_threads";

/**
 * Ends this process soon after the one that started it is gone. From a thread of its own, because the
 * process itself notices nothing while it is inside a feature that never ends.
 */
export const endWithParent = () =>
  new NodeWorkerThreads.Worker(
    `const { workerData: parent } = require("node:worker_threads");
     const isGone = () => {
       // Linux and macOS hand an orphan to another process. Windows keeps the old number.
       if (process.ppid !== parent) return true;
       try { process.kill(parent, 0); return false; } catch (error) { return error.code === "ESRCH"; }
     };
     setInterval(() => { if (isGone()) process.kill(process.pid, "SIGKILL"); }, 2_000);`,
    // Without the flags of this process, which could make another kind of script of the text above.
    { eval: true, execArgv: [], workerData: process.ppid },
  ).unref();
