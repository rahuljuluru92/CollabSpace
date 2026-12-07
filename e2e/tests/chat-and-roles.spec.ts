import { expect, test } from "@playwright/test";
import { createWorkspace, invite, person } from "./helpers";

test("team chat is live and survives a reload", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const bob = await person(browser, "Bob");
  const url = await createWorkspace(alice.page, "Chat room");
  await invite(alice.page, bob.email);
  await bob.page.goto(url);

  const aliceChat = alice.page.getByRole("list", { name: "Chat messages" });
  const bobChat = bob.page.getByRole("list", { name: "Chat messages" });
  await expect(bob.page.getByRole("textbox", { name: "Document" })).toBeEditable();

  // Alice sends; Bob sees it at once.
  await alice.page
    .getByRole("textbox", { name: "Message", exact: true })
    .fill("Standup in 5 minutes?");
  await alice.page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(bobChat).toContainText("Standup in 5 minutes?");
  await expect(bobChat).toContainText("Alice");
  await expect(alice.page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");

  // Bob answers with Enter.
  await bob.page.getByRole("textbox", { name: "Message", exact: true }).fill("Sounds good");
  await bob.page.getByRole("textbox", { name: "Message", exact: true }).press("Enter");
  await expect(aliceChat).toContainText("Sounds good");

  // The conversation is stored, in order, and still there after a reload.
  await bob.page.reload();
  const reloaded = bob.page.getByRole("list", { name: "Chat messages" });
  await expect(reloaded.getByRole("listitem")).toHaveCount(2);
  await expect(reloaded.getByRole("listitem").first()).toContainText("Standup in 5 minutes?");
  await expect(reloaded.getByRole("listitem").last()).toContainText("Sounds good");
});

test("viewers are read-only, and role changes apply live", async ({ browser }) => {
  const alice = await person(browser, "Alice");
  const carol = await person(browser, "Carol");
  const url = await createWorkspace(alice.page, "Roles");
  await invite(alice.page, carol.email, "Viewer");

  const aliceEditor = alice.page.getByRole("textbox", { name: "Document" });
  await aliceEditor.click();
  await aliceEditor.pressSequentially("Read me.", { delay: 20 });
  await expect(alice.page.getByText("All changes saved")).toBeVisible();

  // Carol, a viewer, sees the text but cannot change it.
  await carol.page.goto(url);
  const carolEditor = carol.page.getByRole("textbox", { name: "Document" });
  await expect(carolEditor).toHaveValue("Read me.");
  await expect(carolEditor).not.toBeEditable();
  await expect(carol.page.getByText("View only", { exact: true })).toBeVisible();
  await expect(carol.page.getByRole("button", { name: "Invite", exact: true })).toHaveCount(0);

  // Viewers can still chat.
  await carol.page.getByRole("textbox", { name: "Message", exact: true }).fill("Can I edit?");
  await carol.page.getByRole("button", { name: "Send", exact: true }).click();
  await expect(alice.page.getByRole("list", { name: "Chat messages" })).toContainText(
    "Can I edit?"
  );

  // Alice makes Carol an editor: Carol's editor unlocks without a reload.
  await alice.page.getByLabel("Role for Carol").selectOption("editor");
  await expect(carolEditor).toBeEditable();
  await carolEditor.click();
  await carol.page.keyboard.press("Control+End");
  await carolEditor.pressSequentially(" Yes!", { delay: 20 });
  await expect(aliceEditor).toHaveValue("Read me. Yes!");

  // And back to viewer: locked again.
  await alice.page.getByLabel("Role for Carol").selectOption("viewer");
  await expect(carolEditor).not.toBeEditable();

  await expect(alice.page.getByRole("list", { name: "Activity" })).toContainText(
    "Alice made Carol a viewer"
  );

  // Removing Carol sends her back to the dashboard and the link stops working.
  alice.page.once("dialog", (dialog) => dialog.accept());
  await alice.page.getByRole("button", { name: "Remove Carol" }).click();
  await expect(carol.page.getByRole("heading", { name: "Welcome, Carol" })).toBeVisible();
  await carol.page.goto(url);
  await expect(carol.page.getByRole("heading", { name: "Workspace unavailable" })).toBeVisible();
});
