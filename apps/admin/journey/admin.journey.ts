import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import { rows } from "../../worker/src/test-support.ts";
import { ADMIN_LOGIN, STAFF_LOGIN, seedFixture } from "./fixture.ts";
import { PINNED_NOW, startServer, type JourneyServer } from "./server.ts";

const CONTEXT_OPTIONS = { locale: "en-US", timezoneId: "America/Los_Angeles", viewport: { width: 1440, height: 900 } } as const;
const STEP_TIMEOUT = { timeout: 120_000 } as const;

let server: JourneyServer;
let browser: Browser;
const outsideRequests: string[] = [];

beforeAll(async () => {
  server = await startServer();
  await seedFixture(server.env.DB);
  browser = await chromium.launch({ headless: true });
}, 60_000);

afterAll(async () => {
  await browser.close();
  await server.close();
});

async function openPage(): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext(CONTEXT_OPTIONS);
  context.setDefaultTimeout(10_000);
  const page = await context.newPage();
  page.on("request", (request) => {
    if (!request.url().startsWith(server.origin) && !request.url().startsWith("data:")) outsideRequests.push(request.url());
  });
  // Before the first goto: the app arms its timers at load.
  await page.clock.install({ time: new Date(PINNED_NOW) });
  return { context, page };
}

async function signIn(page: Page, login: { readonly email: string; readonly password: string }): Promise<void> {
  await page.goto(`${server.origin}/sign-in`);
  await page.getByLabel("Email").fill(login.email);
  await page.getByLabel("Password").fill(login.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByRole("heading", { name: "Dashboard" }).waitFor();
}

const textOf = async (locator: Locator) => (await locator.innerText()).replace(/\s+/g, " ").trim();

/** Polls until the value matches, then asserts, so a failure shows the last value seen. */
async function eventually<T>(read: () => Promise<T>, expected: Awaited<T>): Promise<void> {
  const deadline = Date.now() + 10_000;
  let last = await read();
  while (JSON.stringify(last) !== JSON.stringify(expected) && Date.now() < deadline) {
    await Bun.sleep(25);
    last = await read();
  }
  expect(last).toEqual(expected);
}

const deletes = () => server.requests.filter((entry) => entry.method === "DELETE" && entry.path.startsWith("/applications/")).map((entry) => entry.path);
const applicationStatus = async (id: string) => (await rows<{ status: string }>(server.env.DB, "SELECT status FROM user_protocols WHERE id = ?", id))[0]?.status;
const card = (page: Page, label: string) => page.locator(".dash-card").filter({ hasText: label });
const nav = (page: Page, name: string) => page.getByRole("navigation", { name: "Main" }).getByRole("link", { name, exact: true });

describe("admin journey", () => {
  let admin: { context: BrowserContext; page: Page };

  test("ADMIN signs in and the dashboard reads in clinic time", async () => {
    admin = await openPage();
    const { page, context } = admin;
    await signIn(page, ADMIN_LOGIN);
    expect((await context.cookies()).map((cookie) => cookie.name)).toContain("__Host-sid");

    await eventually(() => textOf(page.locator(".dash-date")), "Wednesday, 2 December 2026");
    await eventually(() => textOf(card(page, "Total Patients")), "Total Patients 2 2 still need a real name");
    await eventually(() => textOf(card(page, "Active Protocols")), "Active Protocols 2 Applied to 2 patients");
    await eventually(() => textOf(card(page, "Jobs Today")), "Jobs Today 1 0 sent 1 pending 0 failed");
    await eventually(() => textOf(card(page, "Success Rate (7 days)")), "Success Rate (7 days) 100.0% 3 of 3 delivered");
    await eventually(() => textOf(page.locator(".dash-row").filter({ hasText: "Line p1" }).locator(".dash-time")), "14:30");
  }, STEP_TIMEOUT);

  test("ADMIN saves a patient's real name", async () => {
    const { page } = admin;
    await nav(page, "Patients").click();
    const row = page.locator(".pt-row").filter({ hasText: "Line p1" });
    await row.getByRole("button", { name: "Set name" }).click();
    await row.getByRole("textbox", { name: "Real name" }).fill("Nok Test");
    await row.getByRole("textbox", { name: "Real name" }).press("Enter");
    await eventually(() => textOf(row.locator("strong")), "Nok Test");
    await eventually(() => textOf(row.locator(".pt-joined")), "21 Nov 2026");
    await eventually(async () => (await rows<{ custom_name: string | null }>(server.env.DB, "SELECT custom_name FROM users WHERE id = 'p1'"))[0]?.custom_name, "Nok Test");
  }, STEP_TIMEOUT);

  test("ADMIN sees Settings in the nav and the settings page renders", async () => {
    const { page } = admin;
    await nav(page, "Settings").waitFor();
    await page.getByText("Admin", { exact: true }).waitFor();
    await nav(page, "Settings").click();
    await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
    await page.getByRole("heading", { name: "LINE Official Account" }).waitFor();
  }, STEP_TIMEOUT);

  test("staff page shows sign-in text, invites without mail, and removes with a confirm", async () => {
    const { page } = admin;
    await page.getByRole("navigation", { name: "Settings sections" }).getByRole("link", { name: "Staff" }).click();
    const personRow = (email: string) => page.locator(".staff-row").filter({ hasText: email });
    await eventually(() => textOf(personRow("nurse@clinic.test").locator(".staff-last")), "30 Nov 2026");
    await eventually(() => textOf(personRow("invited@clinic.test").locator(".staff-last")), "Invite sent 29 Nov");

    await page.getByLabel("Email", { exact: true }).fill("new@clinic.test");
    await page.getByLabel("Name", { exact: true }).fill("New Person");
    await page.getByRole("button", { name: "Send invite" }).click();
    const link = page.getByLabel("Set-password link for new@clinic.test");
    await link.waitFor();
    expect((await link.inputValue()).startsWith("/staff/set-password")).toBe(true);
    expect(server.requests.filter((entry) => /mail/i.test(entry.path))).toEqual([]);
    expect(server.lineCalls).toEqual([]);

    const invited = personRow("invited@clinic.test");
    await invited.getByRole("button", { name: "Remove", exact: true }).click();
    const dialog = page.getByRole("alertdialog", { name: "Remove invited@clinic.test" });
    expect(await textOf(dialog)).toContain("This cannot be undone.");
    expect(await page.getByRole("button", { name: /undo/i }).count()).toBe(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    await invited.waitFor();

    await invited.getByRole("button", { name: "Remove", exact: true }).click();
    await dialog.getByRole("button", { name: "Remove" }).click();
    await invited.waitFor({ state: "detached" });
    await eventually(async () => (await rows(server.env.DB, "SELECT id FROM staff_users WHERE id = 'staff-invited'")).length, 0);
  }, STEP_TIMEOUT);

  test("patient detail shows Joined and the history count", async () => {
    const { page } = admin;
    await nav(page, "Patients").click();
    await page.getByRole("link", { name: "View details for Nok Test" }).click();
    await page.getByText("Joined 21 Nov 2026").waitFor();
    const tab = page.getByRole("navigation", { name: "Patient sections" }).getByRole("link", { name: /Message History/ });
    await eventually(() => textOf(tab), "Message History 4");
    await tab.click();
    await page.getByRole("heading", { name: "Message History" }).waitFor();
    await page.getByText("Joined 21 Nov 2026").waitFor();
    await page.getByRole("navigation", { name: "Patient sections" }).getByRole("link", { name: /Protocols/ }).click();
  }, STEP_TIMEOUT);

  test("removing a protocol waits 8 seconds, Undo cancels, and the second removal sends one DELETE", async () => {
    const { page } = admin;
    await page.locator(".pt-app").first().waitFor();
    // Any full reload would drop this marker.
    await page.evaluate("window.journeyMarker = 1");
    await page.clock.pauseAt(new Date(Number(await page.evaluate("Date.now()")) + 1000));
    const appCard = (name: string) => page.locator(".pt-app").filter({ hasText: name });

    await appCard("Protocol pa").getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove protocol" }).click();
    const toast = appCard("Protocol pa").getByRole("status");
    await eventually(() => textOf(toast), "Protocol removed Undo");
    await page.clock.runFor(7_900);
    expect(deletes()).toEqual([]);
    await toast.waitFor();
    await toast.getByRole("button", { name: "Undo" }).click();
    await page.clock.runFor(5_000);
    expect(deletes()).toEqual([]);
    expect(await applicationStatus("a1")).toBe("ACTIVE");

    await appCard("Protocol pb").getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove protocol" }).click();
    await appCard("Protocol pb").getByRole("status").waitFor();
    await page.clock.runFor(7_900);
    expect(deletes()).toEqual([]);
    await page.clock.runFor(200);
    await eventually(async () => deletes(), ["/applications/a2"]);
    await eventually(() => applicationStatus("a2"), "CANCELLED");
    expect(await applicationStatus("a1")).toBe("ACTIVE");
    expect(await page.evaluate("window.journeyMarker")).toBe(1);
    await page.clock.resume();
  }, STEP_TIMEOUT);

  test("Apply refuses a protocol with no sends and allows one with sends", async () => {
    const { page } = admin;
    const before = await rows(server.env.DB, "SELECT id FROM user_protocols");
    await nav(page, "Apply Protocol").click();
    await page.getByRole("combobox", { name: "Patient" }).fill("Line p2");
    await page.getByRole("option", { name: /Line p2/ }).click();
    const protocol = page.getByLabel("Protocol", { exact: true });
    const preview = page.getByRole("button", { name: "Preview Schedule" });

    await protocol.selectOption({ label: "Protocol pz (30 days)" });
    await page.getByText("This protocol has no sends to apply.").waitFor();
    expect(await preview.isDisabled()).toBe(true);
    expect(await page.getByRole("button", { name: "Confirm Application" }).count()).toBe(0);
    expect(await rows(server.env.DB, "SELECT id FROM user_protocols")).toEqual(before);

    await protocol.selectOption({ label: "Protocol pa (30 days)" });
    await preview.waitFor();
    await eventually(() => preview.isEnabled(), true);
    await preview.click();
    const confirm = page.getByRole("button", { name: "Confirm Application" });
    await eventually(() => confirm.isEnabled(), true);
    expect(await rows(server.env.DB, "SELECT id FROM user_protocols")).toEqual(before);
  }, STEP_TIMEOUT);

  test("the protocol list has no delete control", async () => {
    const { page } = admin;
    await nav(page, "Protocols").click();
    await page.getByRole("link", { name: "Protocol pa" }).waitFor();
    expect(await page.getByRole("button", { name: /delete|trash/i }).count()).toBe(0);
    expect(await page.getByRole("link", { name: /delete|trash/i }).count()).toBe(0);
  }, STEP_TIMEOUT);

  test("STAFF has no Settings and the API refuses them", async () => {
    const staff = await openPage();
    const { page } = staff;
    await signIn(page, STAFF_LOGIN);
    expect(await nav(page, "Settings").count()).toBe(0);
    expect(await page.getByText("Admin", { exact: true }).count()).toBe(0);
    await page.goto(`${server.origin}/settings`);
    await page.getByText("You don't have access to this page").waitFor();
    // No Sec-Fetch-Mode: navigate, so these reach the API.
    const status = (path: string) => page.evaluate(`fetch("${path}", { headers: { accept: "application/json" } }).then((response) => response.status)`);
    expect(await status("/settings")).toBe(403);
    expect(await status("/staff")).toBe(403);
    await staff.context.close();
  }, STEP_TIMEOUT);

  test("the browser only talked to the test server", async () => {
    expect(outsideRequests).toEqual([]);
    expect(server.lineCalls).toEqual([]);
    await admin.context.close();
  });
});
