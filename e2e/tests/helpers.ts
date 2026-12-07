import { expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { API_URL, METRICS_TOKEN } from "../shared";

export const PASSWORD = "password123";

export function uniqueEmail(name: string) {
  return `${name.toLowerCase()}_${Date.now()}_${Math.floor(Math.random() * 1e6)}@e2e.test`;
}

export async function register(page: Page, name: string, email: string) {
  await page.goto("/");
  // In login mode the only "Register" button switches the form to sign-up.
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await page.getByLabel("Name").fill(name);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Register", exact: true }).click();
  await expect(page.getByRole("heading", { name: `Welcome, ${name}` })).toBeVisible();
}

/** A signed-in person in their own browser context. */
export async function person(browser: Browser, name: string) {
  const page = await (await browser.newContext()).newPage();
  const email = uniqueEmail(name);
  await register(page, name, email);
  return { page, email, name };
}

/** Creates a workspace from the dashboard and returns its URL. */
export async function createWorkspace(page: Page, name: string) {
  await page.getByLabel("Workspace name").fill(name);
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await expect(page).toHaveURL(/#\/w\/[a-f\d]{24}$/);
  return page.url();
}

/** Invites someone from the workspace's Members panel. */
export async function invite(page: Page, email: string, role: "Editor" | "Viewer" = "Editor") {
  await page.getByLabel("Email").fill(email);
  await page
    .getByLabel("Invite as")
    .selectOption({ label: `${role} (${role === "Editor" ? "can edit" : "read-only"})` });
  await page.getByRole("button", { name: "Invite", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: `Added` })).toContainText(email);
}

/** Reads one counter from the server's Prometheus metrics. */
export async function metric(request: APIRequestContext, series: string) {
  const res = await request.get(`${API_URL}/metrics`, {
    headers: { Authorization: `Bearer ${METRICS_TOKEN}` }
  });
  expect(res.status()).toBe(200);
  const text = await res.text();
  const line = text.split("\n").find((l) => l.startsWith(`${series} `));
  return line ? Number(line.slice(series.length + 1)) : 0;
}
