import { existsSync, readFileSync } from "node:fs";
import { setTimeout as realDelay } from "node:timers/promises";
import { vi } from "vitest";

/**
 * Starts `work` with the timers held, and lets `timeoutMs` pass only once a program it runs has written `file`.
 * A slow machine can then neither time out a program before it has done its part, nor the ones that run after it.
 */
export async function timeOutOnce<T>(file: string, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let settled = false;
    const result = work().finally(() => (settled = true));
    result.catch(() => undefined);
    while (!settled && !(existsSync(file) && readFileSync(file, "utf8") !== "")) await realDelay(5);
    if (settled) throw new Error(`the work ended before ${file} was written`);
    vi.advanceTimersByTime(timeoutMs);
    return await result;
  } finally {
    vi.useRealTimers();
  }
}
