import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DEBOUNCE_MS, DEFAULT_MAX_WAIT_MS } from "./docSync";
import { PROFILES, runTypingBenchmark, type BenchmarkResult } from "./typingBenchmark";

/**
 * How many document writes realistic typing produces with the default sync
 * settings, compared with sending every keystroke (one write each).
 * `npm run bench:writes` prints the table.
 */

const SEEDS = [1, 2, 3, 4, 5];

function average(profileIndex: number, options: { debounceMs?: number; maxWaitMs?: number }) {
  const runs = SEEDS.map((seed) =>
    runTypingBenchmark(PROFILES[profileIndex], {
      ...options,
      seed,
      advance: (ms) => vi.advanceTimersByTime(ms)
    })
  );
  const mean = (key: keyof BenchmarkResult) =>
    runs.reduce((sum, r) => sum + (r[key] as number), 0) / runs.length;
  return {
    profile: PROFILES[profileIndex].name,
    keystrokes: mean("keystrokes"),
    writes: mean("writes"),
    reduction: mean("reduction"),
    latencyP50: mean("latencyP50"),
    latencyP95: mean("latencyP95"),
    latencyMax: Math.max(...runs.map((r) => r.latencyMax))
  };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("write reduction while typing (default settings)", () => {
  const roundTrip = 60;

  it("prints the benchmark table", () => {
    const rows = PROFILES.map((_, i) => average(i, {}));
    console.table(
      rows.map((r) => ({
        typist: r.profile,
        keystrokes: Math.round(r.keystrokes),
        "DB writes": Math.round(r.writes),
        "fewer writes": `${(r.reduction * 100).toFixed(1)}%`,
        "seen by others p50": `${Math.round(r.latencyP50)} ms`,
        p95: `${Math.round(r.latencyP95)} ms`,
        max: `${Math.round(r.latencyMax)} ms`
      }))
    );
    expect(rows).toHaveLength(PROFILES.length);
  });

  it("cuts writes by at least 70% for average and fast typists", () => {
    expect(average(1, {}).reduction).toBeGreaterThanOrEqual(0.7);
    expect(average(2, {}).reduction).toBeGreaterThanOrEqual(0.8);
  });

  it("still at least halves writes for slow typists", () => {
    expect(average(0, {}).reduction).toBeGreaterThanOrEqual(0.5);
  });

  it("never holds a keystroke back longer than the max wait", () => {
    for (let i = 0; i < PROFILES.length; i++) {
      // Worst case: just missed a send, wait out the in-flight edit, then max wait.
      expect(average(i, {}).latencyMax).toBeLessThanOrEqual(DEFAULT_MAX_WAIT_MS + 2 * roundTrip);
    }
  });

  it("beats the old setting (150 ms debounce, no max wait), which starved fast typists", () => {
    const old = { debounceMs: 150, maxWaitMs: Number.MAX_SAFE_INTEGER };
    for (let i = 0; i < PROFILES.length; i++) {
      expect(average(i, {}).reduction).toBeGreaterThan(average(i, old).reduction);
    }
    // Without a max wait, a fast typist's text could stay invisible for over a second.
    expect(average(2, old).latencyMax).toBeGreaterThan(DEFAULT_MAX_WAIT_MS + 2 * roundTrip);
  });

  it("sends every keystroke when batching is off (the baseline)", () => {
    const perKeystroke = average(1, { debounceMs: 0, maxWaitMs: 0 });
    expect(perKeystroke.writes).toBe(perKeystroke.keystrokes);
    expect(DEFAULT_DEBOUNCE_MS).toBeGreaterThan(0);
  });
});
