import { test, expect } from "./base";
import { categoryButton, gotoApp, isServerFnRequest, seedUsers, signInViaApi } from "./helpers";

test("large shelves window nearby rows, scroll to the end, reorder, and switch from cache", async ({ page, context }) => {
    await seedUsers([{ email: "windowing@e2e.test", name: "Windowing",
        categories: [
            { name: "Books", entries: Array.from({ length: 500 }, (_, i) => `Book ${String(i).padStart(3, "0")}`) },
            { name: "Films", entries: Array.from({ length: 300 }, (_, i) => `Film ${i}`) }
        ]
    }]);
    await signInViaApi(context, "windowing@e2e.test");
    await gotoApp(page);
    await expect(page.getByTestId("windowed-entry-grid")).toHaveAttribute("data-entry-count", "500");
    await expect(page.getByText("#1 Book 000", { exact: true })).toBeVisible();
    expect(await page.locator("[data-entry-id]").count()).toBeLessThan(80);
    const scroll = page.getByTestId("dashboard-scroll-region");
    await scroll.evaluate((element) => element.scrollTo({ top: element.scrollHeight }));
    await expect(page.getByText("#500 Book 499", { exact: true })).toBeInViewport();
    expect(await page.locator("[data-entry-id]").count()).toBeLessThan(80);
    await scroll.evaluate((element) => element.scrollTo({ top: 0 }));
    const search = page.getByTestId("dashboard-topbar").getByLabel("Search entries");
    await search.fill("Book 499");
    await page.getByText("#500 Book 499", { exact: true }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Show in Full List", exact: true }).click();
    await expect(search).toHaveValue("");
    await expect(page.getByText("#500 Book 499", { exact: true })).toBeInViewport();
    await scroll.evaluate((element) => element.scrollTo({ top: 0 }));
    const first = page.locator("[data-entry-id]").filter({ hasText: "#1 Book 000" });
    const second = page.locator("[data-entry-id]").filter({ hasText: "#2 Book 001" });
    await expect(first).toBeVisible();
    const a = await first.boundingBox(); const b = await second.boundingBox();
    expect(a && b).toBeTruthy();
    await page.mouse.move(a!.x + a!.width / 2, a!.y + 30);
    await page.mouse.down();
    await page.mouse.move(b!.x + b!.width / 2, b!.y + 30, { steps: 12 });
    await page.mouse.up();
    await expect(page.getByText("#1 Book 001", { exact: true })).toBeVisible();
    let loads = 0;
    page.on("request", (request) => { if (isServerFnRequest(request.url(), "loadCategoryEntries")) loads++; });
    await categoryButton(page, "Films").click();
    await expect(page.getByText("#1 Film 0", { exact: true })).toBeVisible();
    const afterFirstLoad = loads;
    await categoryButton(page, "Books").click();
    await expect(page.getByText("#1 Book 001", { exact: true })).toBeVisible();
    await categoryButton(page, "Films").click();
    await expect(page.getByText("#1 Film 0", { exact: true })).toBeVisible();
    expect(loads).toBe(afterFirstLoad);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByText("#1 Film 0", { exact: true })).toBeVisible();
    await expect.poll(() => page.locator("[data-entry-id]").count()).toBeLessThan(80);
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expect(page.getByText("#300 Film 299", { exact: true })).toBeInViewport();
    expect(await page.locator("[data-entry-id]").count()).toBeLessThan(80);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(page.getByText("#300 Film 299", { exact: true })).toBeInViewport();
    await scroll.evaluate((element) => element.scrollTo({ top: 0 }));
    await expect(page.getByText("#1 Film 0", { exact: true })).toBeVisible();
    expect(await page.locator("[data-entry-id]").count()).toBeLessThan(80);
});

test("public image revalidation checks privacy before returning a 304", async ({ page, context, browser }) => {
    await seedUsers([{ email: "revalidate@e2e.test", name: "Image Revalidation", categories: [{ name: "Books", entries: ["Image book"] }] }]);
    await signInViaApi(context, "revalidate@e2e.test");
    await gotoApp(page);
    const id = await page.locator("[data-entry-id]").first().getAttribute("data-entry-id");
    const uploaded = await context.request.post(`/api/images/${id}`, { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), headers: { "content-type": "image/jpeg", origin: new URL(page.url()).origin } });
    expect(uploaded.ok()).toBe(true);
    await gotoApp(page, "/profile");
    await page.getByLabel("Public profile", { exact: true }).check();
    await page.getByRole("button", { name: "Save Profile", exact: true }).click();
    await expect(page.getByText("Profile saved.")).toBeVisible();
    await page.getByRole("button", { name: "Library & ranking", exact: true }).click();
    await page.getByLabel("Books visibility").selectOption("public");
    await expect(page.getByText("Profile sharing saved.").first()).toBeVisible();
    const anonymous = await browser.newContext();
    try {
        const imageUrl = new URL(`/api/public-images/${id}`, page.url()).toString();
        const image = await anonymous.request.get(imageUrl);
        expect(image.status()).toBe(200);
        expect(image.headers()["cache-control"]).toBe("private, no-cache");
        const etag = image.headers().etag;
        expect(etag).toBeTruthy();
        expect((await anonymous.request.get(imageUrl, { headers: { "if-none-match": etag } })).status()).toBe(304);
        await page.getByLabel("Books visibility").selectOption("private");
        await expect(page.getByText("Profile sharing saved.").first()).toBeVisible();
        expect((await anonymous.request.get(imageUrl, { headers: { "if-none-match": etag } })).status()).toBe(404);
    } finally { await anonymous.close(); }
});

test("large public shelves window rows while keeping every entry reachable", async ({ page, context, browser }) => {
    await seedUsers([{ email: "public-windowing@e2e.test", name: "Public Windowing", categories: [{ name: "Books", entries: Array.from({ length: 200 }, (_, i) => `Public book ${i}`) }] }]);
    await signInViaApi(context, "public-windowing@e2e.test");
    await gotoApp(page, "/profile");
    const slug = await page.getByLabel("Public Handle", { exact: true }).inputValue();
    await page.getByLabel("Public profile", { exact: true }).check();
    await page.getByRole("button", { name: "Save Profile", exact: true }).click();
    await expect(page.getByText("Profile saved.")).toBeVisible();
    await page.getByRole("button", { name: "Library & ranking", exact: true }).click();
    await page.getByLabel("Books visibility").selectOption("public");
    await expect(page.getByText("Profile sharing saved.").first()).toBeVisible();
    const anonymous = await browser.newContext();
    try {
        const viewer = await anonymous.newPage();
        const url = new URL(`/u/${slug}`, page.url()).toString();
        const html = await (await anonymous.request.get(url)).text();
        expect(html).toContain("data-entry-id=");
        await gotoApp(viewer, url);
        await expect(viewer.getByText("#1 Public book 0", { exact: true })).toBeVisible();
        expect(await viewer.locator("[data-entry-id]").count()).toBeLessThan(80);
        await viewer.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await expect(viewer.getByText("#200 Public book 199", { exact: true })).toBeInViewport();
        await viewer.setViewportSize({ width: 390, height: 844 });
        await viewer.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
        await expect(viewer.getByText("#200 Public book 199", { exact: true })).toBeInViewport();
    } finally { await anonymous.close(); }
});
