import { expect, test } from "@playwright/test";
import { createWorkspace, invite, metric, person } from "./helpers";

/**
 * Whole-system check of the write-reduction claim: a person types in a real
 * browser, at a realistic and uneven pace, while a collaborator watches. The
 * server counts the MongoDB write commands its driver actually sends.
 */

const DOC_WRITES = 'syncspace_mongo_writes_total{collection="workspaces",op="findAndModify"}';
const ACTIVITY_WRITES = 'syncspace_mongo_writes_total{collection="activitylogs",op="insert"}';

/** Seeded, so every run types with the same rhythm. */
function rhythm(seed: number) {
  let a = seed;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  // About 60 words per minute: ~200 ms between keys, log-normally spread,
  // with an occasional pause between words.
  return (previous: string) => {
    const normal =
      Math.sqrt(-2 * Math.log(Math.max(random(), 1e-9))) * Math.cos(2 * Math.PI * random());
    let gap = Math.exp(Math.log(200) - 0.1 + 0.45 * normal);
    if (previous === " " && random() < 0.1) gap += 300 + random() * 900;
    return Math.round(gap);
  };
}

test("typing writes the document far less often than once per keystroke", async ({
  browser,
  request
}) => {
  test.setTimeout(120_000);
  const alice = await person(browser, "Typist");
  const bob = await person(browser, "Watcher");
  const url = await createWorkspace(alice.page, "Benchmark");
  await invite(alice.page, bob.email);
  await bob.page.goto(url);

  const editor = alice.page.getByRole("textbox", { name: "Document" });
  const watcher = bob.page.getByRole("textbox", { name: "Document" });
  await expect(watcher).toBeEditable();
  await editor.click();

  const text =
    "Notes from today: ship the editor next sprint, fix the sync bugs first, " +
    "then review the roadmap with owners and dates.";
  const nextGap = rhythm(7);
  const docBefore = await metric(request, DOC_WRITES);
  const activityBefore = await metric(request, ACTIVITY_WRITES);

  for (let i = 0; i < text.length; i++) {
    await alice.page.keyboard.type(text[i]);
    await alice.page.waitForTimeout(nextGap(text[i]));
  }

  // Nothing is lost: the collaborator ends up with exactly the typed text.
  await expect(watcher).toHaveValue(text);
  await expect(alice.page.getByText("All changes saved")).toBeVisible();

  const docWrites = (await metric(request, DOC_WRITES)) - docBefore;
  const activityWrites = (await metric(request, ACTIVITY_WRITES)) - activityBefore;
  const reduction = 1 - docWrites / text.length;
  const summary =
    `${text.length} keystrokes -> ${docWrites} document writes ` +
    `(${(reduction * 100).toFixed(1)}% fewer than one per keystroke), ` +
    `${activityWrites} activity-log write(s)`;
  console.log(summary);
  test.info().annotations.push({ type: "write volume", description: summary });

  expect(docWrites).toBeGreaterThan(0);
  expect(reduction).toBeGreaterThanOrEqual(0.7);
  // Activity for a burst of edits is throttled to one entry per minute.
  expect(activityWrites).toBeLessThanOrEqual(1);
});
