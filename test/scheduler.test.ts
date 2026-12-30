import { afterEach, describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { ScanScheduler } from "../src/scan/scheduler.ts";
import type { ScanResult } from "../src/scan/scanner.ts";
import type { ScanTrigger } from "../src/types.ts";

function poolWithOneConnection(query = async () => ({ rows: [{ id: "c1" }] })): Pool {
  return { query } as unknown as Pool;
}

describe("ScanScheduler", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("sweeps once a day and retries a sweep that was skipped", async () => {
    const triggers: ScanTrigger[] = [];
    const results: ScanResult[] = [{ skipped: true }];
    let now = new Date("2026-12-30T10:00:00.000Z");
    const scheduler = new ScanScheduler({
      pool: poolWithOneConnection(),
      scanner: {
        async scan(_id, trigger) {
          triggers.push(trigger);
          return results.shift() ?? { skipped: false };
        },
      },
      intervalMinutes: 5,
      now: () => now,
    });

    await scheduler.runOnce();
    await scheduler.runOnce();
    await scheduler.runOnce();
    now = new Date("2026-12-31T10:00:00.000Z");
    await scheduler.runOnce();

    expect(triggers).toEqual(["sweep", "sweep", "poll", "sweep"]);
  });

  it("keeps polling after a database error", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const scan = vi.fn(async () => ({ skipped: false }));
    let calls = 0;
    const scheduler = new ScanScheduler({
      pool: poolWithOneConnection(async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("database down");
        }
        return { rows: [{ id: "c1" }] };
      }),
      scanner: { scan },
      intervalMinutes: 5,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(scan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(scan).toHaveBeenCalledTimes(1);
    await scheduler.stop();
  });

  it("leaves no timer behind when stopped during a scan", async () => {
    vi.useFakeTimers();
    let finishScan = () => {};
    const scheduler = new ScanScheduler({
      pool: poolWithOneConnection(),
      scanner: {
        scan: () =>
          new Promise<ScanResult>((resolve) => {
            finishScan = () => resolve({ skipped: false });
          }),
      },
      intervalMinutes: 5,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    const stopped = scheduler.stop();
    finishScan();
    await stopped;
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
