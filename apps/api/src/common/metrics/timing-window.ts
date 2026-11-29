import { Logger } from '@nestjs/common';

/**
 * Per-minute timing summary: count, p50, p95, max and a bad-outcome count per
 * key, logged once a minute and then reset. In memory, per process, no
 * dependency. Bounded: at most MAX_KEYS keys (the rest go to "other") and at
 * most MAX_SAMPLES samples per key per window, so a flood of unusual paths or
 * requests cannot grow memory without limit.
 *
 * Keys must never contain ids, usernames or query strings: they are route
 * patterns such as "GET /api/v1/employees/:id".
 */
const MAX_KEYS = 200;
const MAX_SAMPLES = 1000;
const FLUSH_MS = 60_000;
const TOP_N = 20;

interface Bucket {
  count: number;
  bad: number;
  samples: number[];
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i]!;
}

export class TimingWindow {
  private buckets = new Map<string, Bucket>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly log: Logger;

  constructor(
    private readonly name: string,
    private readonly unit: string,
    private readonly badLabel: string,
  ) {
    this.log = new Logger(name);
  }

  record(key: string, value: number, bad: boolean): void {
    if (!Number.isFinite(value)) return;
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= MAX_KEYS) key = 'other';
      b = this.buckets.get(key) ?? { count: 0, bad: 0, samples: [] };
      this.buckets.set(key, b);
    }
    b.count++;
    if (bad) b.bad++;
    if (b.samples.length < MAX_SAMPLES) b.samples.push(value);
    if (!this.timer) {
      this.timer = setInterval(() => this.flush(), FLUSH_MS);
      this.timer.unref();
    }
  }

  /** Summaries for the current window, busiest keys first. Resets the window. */
  drain(): Array<{ key: string; count: number; p50: number; p95: number; max: number; bad: number }> {
    const rows = [...this.buckets].map(([key, b]) => {
      const sorted = [...b.samples].sort((x, y) => x - y);
      return {
        key,
        count: b.count,
        p50: percentile(sorted, 50),
        p95: percentile(sorted, 95),
        max: sorted[sorted.length - 1] ?? 0,
        bad: b.bad,
      };
    });
    this.buckets = new Map();
    return rows.sort((a, b) => b.count - a.count);
  }

  private flush(): void {
    const rows = this.drain();
    if (rows.length === 0) return;
    for (const r of rows.slice(0, TOP_N)) {
      this.log.log(
        `last 60s ${r.key} n=${r.count} p50=${round(r.p50)}${this.unit} p95=${round(r.p95)}${this.unit} max=${round(r.max)}${this.unit} ${this.badLabel}=${r.bad}`,
      );
    }
  }
}

function round(v: number): number {
  return v < 1 ? Math.round(v * 1000) / 1000 : Math.round(v);
}

/** API request durations by method and route pattern; "bad" = 5xx responses. */
export const requestTimings = new TimingWindow('http-metrics', 'ms', 'errors5xx');

/** Browser Web Vitals by metric and page route; "bad" = rated poor. */
export const webVitalTimings = new TimingWindow('web-vitals', '', 'poor');
