import { DocSync, type DocSyncOptions, type OutgoingEdit, type UpdateAck } from "./docSync";

/**
 * Typing benchmark for the sync engine: how many document writes (edits sent
 * to the server, each one MongoDB write) does a realistic typist produce, and
 * how long until collaborators see each keystroke?
 *
 * Deterministic: a seeded random generator drives the typing rhythm, and
 * time is simulated with fake timers by the caller (see writeReduction.test.ts).
 */

export type TypingProfile = {
  name: string;
  wordsPerMinute: number;
  /** Spread of the time between keystrokes (log-normal sigma). */
  jitter: number;
  /** Chance of a short hesitation (0.3–1.2 s) at a word boundary. */
  hesitation: number;
};

export const PROFILES: TypingProfile[] = [
  { name: "slow (40 WPM)", wordsPerMinute: 40, jitter: 0.5, hesitation: 0.15 },
  { name: "average (60 WPM)", wordsPerMinute: 60, jitter: 0.45, hesitation: 0.1 },
  { name: "fast (90 WPM)", wordsPerMinute: 90, jitter: 0.4, hesitation: 0.06 }
];

export type BenchmarkResult = {
  profile: string;
  keystrokes: number;
  writes: number;
  /** 1 - writes / keystrokes. One write per keystroke would be 0. */
  reduction: number;
  /** Time from a keystroke until the server has confirmed it (ms). */
  latencyP50: number;
  latencyP95: number;
  latencyMax: number;
};

/** Small, fast, seeded PRNG (mulberry32). */
export function seededRandom(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS =
  "the team agreed to ship the new editor next sprint after we fix sync bugs review the " +
  "design notes and update the roadmap with owners and dates so everyone knows what comes next";

/** Builds the text and the delay before each keystroke. */
export function typingSession(profile: TypingProfile, chars: number, seed: number) {
  const random = seededRandom(seed);
  const words = WORDS.split(" ");
  // Standard definition: one "word" is five characters.
  const meanGap = 60_000 / (profile.wordsPerMinute * 5);
  const mu = Math.log(meanGap) - (profile.jitter * profile.jitter) / 2;

  let text = "";
  let sentenceWords = 0;
  while (text.length < chars) {
    const word = words[Math.floor(random() * words.length)];
    sentenceWords += 1;
    const endSentence = sentenceWords >= 8 + Math.floor(random() * 8);
    text += word + (endSentence ? ". " : " ");
    if (endSentence) sentenceWords = 0;
  }
  text = text.slice(0, chars);

  const gaps: number[] = [];
  for (let i = 0; i < text.length; i++) {
    // Box-Muller: a normal sample for the log-normal gap between keys.
    const u = Math.max(random(), 1e-9);
    const normal = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
    let gap = Math.exp(mu + profile.jitter * normal);
    const previous = text[i - 1];
    if (previous === "." && text[i] === " ")
      gap += 800 + random() * 1700; // end of sentence
    else if (previous === " " && random() < profile.hesitation) gap += 300 + random() * 900;
    gaps.push(Math.round(gap));
  }
  return { text, gaps };
}

function percentile(sorted: number[], p: number) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/**
 * Types `chars` characters through a DocSync wired to a simulated server
 * that acknowledges each edit after `roundTripMs`. The caller must have fake
 * timers installed; `advance(ms)` moves them forward.
 */
export function runTypingBenchmark(
  profile: TypingProfile,
  options: DocSyncOptions & {
    chars?: number;
    seed?: number;
    roundTripMs?: number;
    advance: (ms: number) => void;
  }
): BenchmarkResult {
  const { chars = 600, seed = 42, roundTripMs = 60, advance, ...syncOptions } = options;
  const { text, gaps } = typingSession(profile, chars, seed);

  let version = 1;
  let writes = 0;
  const typedAt: number[] = [];
  const confirmedAt: number[] = new Array(text.length).fill(Number.NaN);
  let confirmedUpTo = 0; // keystrokes [0, confirmedUpTo) are confirmed

  const sync = new DocSync(
    { content: "", version },
    {
      isConnected: () => true,
      sendEdit: (edit: OutgoingEdit, done: (err: Error | null, ack?: UpdateAck) => void) => {
        writes += 1;
        setTimeout(() => {
          version += 1;
          // Typing only appends here, so an edit of length n covers keystrokes 0..n-1.
          for (; confirmedUpTo < edit.content.length; confirmedUpTo++) {
            confirmedAt[confirmedUpTo] = Date.now();
          }
          done(null, { ok: true, version });
        }, roundTripMs);
      },
      join: () => {},
      reconnect: () => {}
    },
    { onRemoteText: () => {}, onVersion: () => {}, onDirty: () => {}, onError: () => {} },
    syncOptions
  );
  sync.connected();
  sync.sync({ content: "", version });

  for (let i = 0; i < text.length; i++) {
    advance(gaps[i]);
    typedAt.push(Date.now());
    sync.localChange(text.slice(0, i + 1));
  }
  advance(10_000); // let the last batch go out and be acknowledged
  sync.dispose();

  if (confirmedUpTo !== text.length) throw new Error("benchmark: not every keystroke was synced");
  const latencies = typedAt.map((t, i) => confirmedAt[i] - t).sort((a, b) => a - b);
  return {
    profile: profile.name,
    keystrokes: text.length,
    writes,
    reduction: 1 - writes / text.length,
    latencyP50: percentile(latencies, 50),
    latencyP95: percentile(latencies, 95),
    latencyMax: latencies[latencies.length - 1]
  };
}
