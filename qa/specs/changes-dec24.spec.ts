import { resetDb } from "../support/db";
import { expect, stamp, test } from "../support/fixtures";

// Owner change list of 24 Dec 2026: search boxes, Open on every follow-up, post office branch, joint account
// on "Add product directly", Settings fields on the proposal page, photo compression, Esevai direct cash.
test.beforeAll(async () => {
  await resetDb();
});

test("[DEC-01] Follow-ups: search, and every row has Open", async ({ page, loginAs }) => {
  await loginAs("superadmin");
  await page.goto("/followups?tab=upcoming");
  await page.getByLabel("Name or mobile").fill("zzzz-nobody");
  await expect(page.getByText("Nothing here.")).toBeVisible();
  for (const tab of ["open", "later", "upcoming", "closed"]) {
    await page.goto(`/followups?tab=${tab}`);
    const rows = page.locator("tbody tr").filter({ hasNotText: "Nothing here." });
    await expect(rows.getByRole("button", { name: "Open" }).or(rows.getByRole("link", { name: "Open" }))).toHaveCount(await rows.count());
  }
});

test("[DEC-02] Renewals: search by customer name", async ({ page, loginAs }) => {
  await loginAs("superadmin");
  await page.goto("/renewals?tab=customers");
  await page.getByLabel("Customer name").fill("Rajesh");
  await expect(page).toHaveURL(/q=Rajesh/);
  await expect(page.getByRole("cell", { name: "Rajesh Kumar" })).toBeVisible();
  // Typos are allowed, so close names (Ramesh) may be listed too; unrelated ones may not.
  await expect(page.getByRole("cell", { name: /Meena|Lakshmi|Divya/ })).toHaveCount(0);
});

test("[DEC-03] Every other list screen has the search box", async ({ page, loginAs }) => {
  await loginAs("superadmin");
  for (const path of ["/direct-bills", "/expenses", "/esevai", "/tickets", "/messages", "/receipts/groups"]) {
    await page.goto(path);
    const box = page.getByRole("searchbox").first();
    await box.fill("zzzz-nobody");
    await expect(page).toHaveURL(/q=zzzz-nobody/);
    await expect(page.getByText(/Nothing|No direct bills|No bill groups|No tickets/).first()).toBeVisible();
  }
});

test("[DEC-04] Add product directly: joint account, no branch field; the proposal page has branch and nominee", async ({ page, loginAs, db, shell }) => {
  const c = await db.customer.findFirstOrThrow({ where: { name: "Rajesh Kumar" } });
  const rd = await db.product.findFirstOrThrow({ where: { productType: "PoRd", active: true } });
  await loginAs("superadmin");
  await page.goto(`/customers/${c.id}/add-product`);
  await page.getByLabel("Product *").selectOption(rd.id);
  await page.getByLabel(/^Scheme \/ tenure/).selectOption({ index: 1 });
  await expect(page.getByLabel(/^Post office branch/)).toHaveCount(0);
  await page.getByLabel(/^Amount/).fill("500");
  await page.getByLabel(/^Pay mode/).selectOption("Monthly");
  await page.getByRole("checkbox", { name: "Joint account" }).check();
  await page.getByRole("button", { name: "New person" }).click();
  await page.getByLabel("Second holder name").fill("Meena Joint");
  await page.getByLabel("Mobile", { exact: true }).fill("9000011122");
  await page.getByRole("button", { name: "Save product" }).first().click();
  await shell.confirmSave();
  await expect(page).toHaveURL(/\/proposals\//);
  await expect(page.getByText("Meena Joint").first()).toBeVisible();

  await page.getByRole("combobox", { name: "Post office branch" }).selectOption("Mylapore");
  await page.getByLabel(/^Nominee$|^Nominee \*/).fill("Priya");
  await page.getByLabel("Nominee relationship").selectOption("Spouse");
  const acct = `QA-JT-${stamp()}`;
  await page.getByLabel(/^Account number/).fill(acct);
  await page.getByRole("button", { name: "Save proposal" }).click();
  await shell.confirmSave();
  await expect(page.getByText("issued and moved to")).toBeVisible();
  const pol = await db.policy.findFirstOrThrow({ where: { policyNumber: acct }, include: { secondHolder: true } });
  expect([pol.secondHolder?.name, pol.nominee, pol.customValues]).toEqual(["Meena Joint", "Priya", { "Post office branch": "Mylapore" }]);
});

test("[DEC-05] Settings: post office branch list feeds the proposal page", async ({ page, loginAs }) => {
  await loginAs("superadmin");
  await page.goto("/settings/dropdowns?list=postOfficeBranch");
  await expect(page.getByRole("cell", { name: "Mylapore" })).toBeVisible();
});

test("[DEC-06] A big photo is compressed by itself on upload", async ({ page, loginAs, db }) => {
  const c = await db.customer.findFirstOrThrow({ where: { name: "Rajesh Kumar" } });
  await loginAs("superadmin");
  await page.goto(`/customers/${c.id}`);
  // A 3000 x 2000 noisy picture, saved large – like a phone photo.
  const big = Buffer.from(await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 3000;
    canvas.height = 2000;
    const ctx = canvas.getContext("2d")!;
    for (let x = 0; x < 3000; x += 6) for (let y = 0; y < 2000; y += 6) {
      ctx.fillStyle = `hsl(${(x * 7 + y * 13) % 360} 60% 50%)`;
      ctx.fillRect(x, y, 6, 6);
    }
    return canvas.toDataURL("image/jpeg", 1).split(",")[1];
  }), "base64");
  const file = { name: "scan.jpg", mimeType: "image/jpeg", buffer: big };

  await page.getByLabel("File", { exact: true }).setInputFiles(file);
  await page.getByRole("combobox", { name: "What is the file" }).selectOption("Policy document");
  await page.getByRole("button", { name: "Attach file" }).click();
  await expect(page.getByRole("link", { name: "scan.jpg" })).toBeVisible();
  const saved = await db.attachment.findFirstOrThrow({ where: { ownerId: c.id, fileName: "scan.jpg" } });
  expect(saved.size).toBeLessThan(big.length / 3);

  await page.getByLabel("Customer photo").setInputFiles(file);
  await expect(page.getByRole("img", { name: /Photo of/ })).toBeVisible();
  console.log(`original ${Math.round(big.length / 1024)} KB, saved ${Math.round(saved.size / 1024)} KB`);
});

test("[DEC-07] Esevai: Direct – cash payment saves an entry", async ({ page, loginAs, db }) => {
  await loginAs("superadmin");
  await page.goto("/esevai");
  const before = await db.serviceTransaction.count({ where: { paidVia: "Cash" } });
  await page.getByLabel("Service", { exact: true }).selectOption("CERT");
  await page.getByLabel("Service / application no.").fill("APP-1");
  await page.getByRole("textbox", { name: "Mobile", exact: true }).fill("9000022233");
  await page.getByLabel("Name", { exact: true }).fill("Walk In");
  await page.getByLabel("Paid from").selectOption({ label: "Direct – cash payment" });
  await page.getByLabel("Collected by").selectOption("UPI");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => db.serviceTransaction.count({ where: { paidVia: "Cash" } })).toBe(before + 1);
});
