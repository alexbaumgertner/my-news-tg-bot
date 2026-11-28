import { spawn } from "node:child_process";

/** The lock file of the systemd units. See `deploy/` and `docs/DEPLOY.md`. */
export const DEFAULT_LOCK_PATH = "/var/lib/newsbot/pipeline.lock";

/** Time to wait for the `flock` child to report the lock. */
const ACQUIRE_TIMEOUT_MS = 10_000;

/** Thrown when another digest or pipeline run holds the lock. */
export class LockBusyError extends Error {
  constructor() {
    super("Another digest or pipeline run holds the lock");
    this.name = "LockBusyError";
  }
}

/** Run `task` while this process holds the shared lock. Throws `LockBusyError` when busy. */
export type WithLock = <T>(task: () => Promise<T>) => Promise<T>;

/**
 * Take the same `flock` lock as the systemd units. A child process runs
 * `flock -n <file> sh -c 'echo locked; cat'` and holds the lock. When this process ends,
 * the pipe closes, `cat` exits and the lock is released. Fails when `flock` is missing
 * or the lock file cannot be opened.
 */
export function createFlockGuard(lockPath: string = DEFAULT_LOCK_PATH): WithLock {
  return async (task) => {
    const child = spawn("flock", ["-n", "-E", "75", lockPath, "sh", "-c", "echo locked; cat"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const release = (): void => {
      child.stdin.end();
      child.kill("SIGTERM");
    };
    try {
      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        const timer = setTimeout(
          () => reject(new Error("Timed out while taking the lock")),
          ACQUIRE_TIMEOUT_MS,
        );
        const done = (fn: () => void): void => {
          clearTimeout(timer);
          fn();
        };
        child.stderr.on("data", (chunk: Buffer) => {
          if (stderr.length < 2000) stderr += chunk.toString();
        });
        child.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("locked")) done(resolve);
        });
        child.on("error", (error) => done(() => reject(error)));
        child.on("close", (code) =>
          done(() =>
            code === 75
              ? reject(new LockBusyError())
              : reject(new Error(`flock failed (exit ${code}): ${stderr.trim()}`)),
          ),
        );
      });
      return await task();
    } finally {
      release();
    }
  };
}
