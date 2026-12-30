import type { Pool } from "pg";
import { listActiveConnections } from "../db/repos.ts";
import type { Scanner } from "./scanner.ts";
import { noopLogger, type AppLogger } from "../types.ts";

const MAX_CONCURRENT_SCANS = 5;
const SWEEP_INTERVAL_MS = 24 * 60 * 60_000;

export interface SchedulerDeps {
  pool: Pool;
  scanner: Pick<Scanner, "scan">;
  intervalMinutes: number;
  now?: () => Date;
  logger?: AppLogger;
}

export class ScanScheduler {
  private stopped = false;
  private timer?: NodeJS.Timeout;
  private current: Promise<void> = Promise.resolve();
  private readonly lastSweepAt = new Map<string, number>();
  private readonly deps: SchedulerDeps;

  constructor(deps: SchedulerDeps) {
    this.deps = deps;
  }

  start(): void {
    this.schedule(0);
  }

  private schedule(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    this.timer = setTimeout(() => {
      this.current = this.runOnce()
        .catch(() => (this.deps.logger ?? noopLogger).warn({}, "scheduled_scan_failed"))
        .finally(() => this.schedule(this.deps.intervalMinutes * 60_000));
    }, delayMs);
  }

  async runOnce(): Promise<void> {
    const connections = await listActiveConnections(this.deps.pool);
    for (let i = 0; i < connections.length && !this.stopped; i += MAX_CONCURRENT_SCANS) {
      const chunk = connections.slice(i, i + MAX_CONCURRENT_SCANS);
      await Promise.allSettled(chunk.map((connection) => this.scanConnection(connection.id)));
    }
  }

  // A due sweep replaces that round's poll, so the two never compete for the mailbox lock.
  private async scanConnection(connectionId: string): Promise<void> {
    const nowMs = (this.deps.now?.() ?? new Date()).getTime();
    const lastSweep = this.lastSweepAt.get(connectionId);
    const sweepDue = lastSweep === undefined || nowMs - lastSweep >= SWEEP_INTERVAL_MS;
    const result = await this.deps.scanner.scan(connectionId, sweepDue ? "sweep" : "poll");
    if (sweepDue && !result.skipped && !result.code) {
      this.lastSweepAt.set(connectionId, nowMs);
    }
  }

  async stop(graceMs = 10_000): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<void>((resolve) => {
      graceTimer = setTimeout(resolve, graceMs);
    });
    await Promise.race([this.current, grace]);
    clearTimeout(graceTimer);
  }
}
