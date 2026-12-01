import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./base";
import { activeRanking, finalizeNewEntryWithoutImage, gotoApp, openDesktopNewEntry, openNewCategoryDialog, openQueueWorkspace, queueCount, seedUsers, signInViaApi, winMatchups } from "./helpers";
import { BASE_URL } from "./constants";

const RANKER = {
    email: "ranker@e2e.test",
    name: "Ranker",
    categories: [{ name: "Movies", entries: ["Alpha", "Beta", "Gamma"] }]
};

const DAY_MS = 24 * 60 * 60 * 1000;

function currentDateTimestamp() {
    const today = new Date();
    return Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
}

function dateInputValue(timestamp: number) {
    return new Date(timestamp).toISOString().slice(0, 10);
}

async function forceRankingDisplayPhase(
    page: Page,
    email: string,
    phase: "binary" | "placement_check" | "local_repair"
) {
    const response = await page.request.post(`${BASE_URL}/api/test/ranking-display-phase`, {
        data: { email, phase }
    });
    if (!response.ok()) {
        throw new Error(`Failed to force ranking display phase: ${response.status()} ${await response.text()}`);
    }
}

function rankingPanel(page: Page, label: string) {
    const phase = { "Binary Rank": "binary", "Placement Check": "placement_check", "Local Repair": "local_repair" }[label];
    return page.locator(`[data-testid="binary-rank-panel"][data-phase="${phase}"]`);
}

async function clickLowerRankedRepairChoice(panel: Locator, orderedNames: string[]) {
    const choices = panel.getByTestId("repair-choice-card");
    const choiceNames = await choices.evaluateAll((nodes) =>
        nodes.map((node) => node.querySelector("strong")?.textContent?.trim() ?? "")
    );
    let lowerChoiceIndex = -1;
    let lowerRankIndex = -1;

    choiceNames.forEach((name, choiceIndex) => {
        const rankIndex = orderedNames.indexOf(name);
        if (rankIndex > lowerRankIndex) {
            lowerRankIndex = rankIndex;
            lowerChoiceIndex = choiceIndex;
        }
    });

    if (lowerChoiceIndex < 0) {
        throw new Error(`No visible repair choice matched the seeded ranking order: ${choiceNames.join(", ")}`);
    }

    await choices.nth(lowerChoiceIndex).locator("button.block").click();
}

test.describe("Ranking", () => {
    test("mobile dashboard opens on compact app content and drawer tools work @smoke", async ({
        page,
        context
    }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await seedUsers([{
            email: "mobile@e2e.test",
            name: "Mobile",
            queueSettings: {
                enabled: true,
                promptForMissingImages: false
            },
            categories: [
                { name: "Books", entries: ["Dune", "Hyperion", "Foundation"] },
                { name: "Movies", entries: ["Arrival"] }
            ]
        }]);
        await signInViaApi(context, "mobile@e2e.test");
        await gotoApp(page);

        const mobileHeader = page.getByTestId("mobile-dashboard-header");
        await expect(mobileHeader).toBeVisible();
        await expect(mobileHeader.getByRole("heading", { name: "Books" })).toBeVisible();
        await expect(page.getByText("New Category")).toBeHidden();

        await mobileHeader.getByRole("button", { name: "New entry" }).click();
        const newEntryDialog = page.getByRole("dialog", { name: "New Entry" });
        const newEntryInput = newEntryDialog.getByPlaceholder("New entry");
        await expect(newEntryInput).toBeVisible();
        await expect(newEntryInput).toBeFocused();
        await newEntryDialog.getByRole("button", { name: "Close" }).click();

        const headerBox = await mobileHeader.boundingBox();
        expect(headerBox?.height).toBeLessThan(140);

        const firstCardWidth = await page.locator("[data-entry-id]").first().evaluate((element) => element.getBoundingClientRect().width);
        expect(firstCardWidth).toBeGreaterThan(140);
        expect(firstCardWidth).toBeLessThan(210);
        await mobileHeader.getByLabel("Search entries").fill("Dune");
        await expect(page.getByText("#1 Dune")).toBeVisible();
        const filteredCardWidth = await page.locator("[data-entry-id]").first().evaluate((element) => element.getBoundingClientRect().width);
        expect(Math.abs(filteredCardWidth - firstCardWidth)).toBeLessThanOrEqual(1);
        await mobileHeader.getByLabel("Search entries").fill("");

        await page.getByTestId("mobile-tools-trigger").click();
        let drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await expect(drawer.getByText("New Entry")).toBeVisible();
        await drawer.locator("[data-category-id]").filter({ hasText: "Movies" }).getByRole("button").first().click();
        await expect(drawer).toBeHidden();
        await expect(mobileHeader.getByRole("heading", { name: "Movies" })).toBeVisible();

        await page.getByTestId("mobile-tools-trigger").click();
        drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await drawer.getByRole("button", { name: "New Entry" }).click();
        await expect(drawer).toBeHidden({ timeout: 15_000 });
        let mobilePanel = page.getByRole("dialog", { name: "New Entry" });
        await mobilePanel.getByPlaceholder("New entry").fill("Memento");
        await mobilePanel.getByPlaceholder("New entry").press("Enter");
        await expect(mobilePanel).toBeHidden({ timeout: 15_000 });
        await finalizeNewEntryWithoutImage(page);

        await page.getByTestId("mobile-tools-trigger").click();
        drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await drawer.getByRole("button", { name: /^Queue/ }).click();
        await expect(drawer).toBeHidden();
        mobilePanel = page.getByRole("dialog", { name: "Queue" });
        await expect(mobilePanel.getByText("1 queued")).toBeVisible();
        await expect(mobilePanel.getByText("Memento").first()).toBeVisible();
        await mobilePanel.getByLabel("Actions for queued Memento").click();
        await expect(page.getByRole("menuitem", { name: "Rank Now" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Pick image" })).toBeEnabled();
        await page.getByRole("menuitem", { name: "Pick image" }).click();
        await expect(mobilePanel).toBeHidden();
        const imagePicker = page.locator("section", { hasText: "Pick Image" }).first();
        await expect(imagePicker.getByRole("button", { name: "Close" })).toBeVisible();
        await expect(imagePicker.getByRole("button", { name: "Paste Image" })).toBeVisible();
        const imagePickerOverflow = await imagePicker.evaluate((element) => getComputedStyle(element).overflowY);
        expect(imagePickerOverflow).toBe("auto");
        await imagePicker.getByRole("button", { name: "Close" }).click();
        await expect(imagePicker).toBeHidden();

        await page.getByTestId("mobile-tools-trigger").click();
        drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await drawer.getByRole("button", { name: /^Queue/ }).click();
        mobilePanel = page.getByRole("dialog", { name: "Queue" });
        await mobilePanel.getByLabel("Actions for queued Memento").click();
        await expect(page.getByRole("menuitem", { name: "Remove" })).toBeEnabled();
    });

    test("mobile tap action menus expose entry, category, queue, and ranking actions", async ({
        page,
        context
    }) => {
        await page.setViewportSize({ width: 390, height: 844 });
        await seedUsers([{
            ...RANKER,
            queueSettings: {
                enabled: false,
                promptForMissingImages: false
            }
        }]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);

        await page.getByLabel("Actions for Alpha").click();
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Pick Image" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Rerank" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Change Category" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Delete" })).toBeEnabled();
        await page.keyboard.press("Escape");

        await page.getByTestId("mobile-tools-trigger").click();
        let drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await drawer.getByLabel("Actions for Movies").click();
        await expect(page.getByRole("menuitem", { name: "Repair This Category" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Delete" })).toBeEnabled();
        await page.keyboard.press("Escape");
        await drawer.getByRole("button", { name: "Close", exact: true }).click();

        await page.getByTestId("mobile-tools-trigger").click();
        drawer = page.getByRole("dialog", { name: "Dashboard tools" });
        await drawer.getByRole("button", { name: "New Entry" }).click();
        await expect(drawer).toBeHidden({ timeout: 15_000 });
        const newEntryPanel = page.getByRole("dialog", { name: "New Entry" });
        await newEntryPanel.getByPlaceholder("New entry").fill("Zeta");
        await newEntryPanel.getByPlaceholder("New entry").press("Enter");
        await expect(newEntryPanel).toBeHidden({ timeout: 15_000 });
        await finalizeNewEntryWithoutImage(page);
        await expect(activeRanking(page)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByTestId("ranking-choice-card")).toHaveCount(2);
        const choiceBoxes = await page.getByTestId("ranking-choice-card").evaluateAll((nodes) =>
            nodes.map((node) => {
                const box = node.getBoundingClientRect();
                return {
                    top: box.top,
                    width: box.width
                };
            })
        );
        expect(Math.abs(choiceBoxes[0].top - choiceBoxes[1].top)).toBeLessThanOrEqual(2);
        expect(choiceBoxes[0].width).toBeLessThan(210);

        await page.getByLabel("Actions for Zeta").click();
        await expect(page.getByRole("menuitem", { name: "Pick Image" })).toBeEnabled();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        await page.getByLabel("Rename Zeta").fill("Zeta Prime");
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect(page.getByLabel("Actions for Zeta Prime")).toBeVisible({ timeout: 15_000 });
    });

    test("dashboard topbar stays flush while the entry list scrolls", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "layout@e2e.test",
            name: "Layout",
            categories: [{
                name: "Long List",
                entries: Array.from({ length: 30 }, (_, index) => `Item ${index + 1}`)
            }]
        }]);
        await signInViaApi(context, "layout@e2e.test");
        await gotoApp(page);
        await expect(page.getByText("#1 Item 1")).toBeVisible();

        const scroller = page.getByTestId("dashboard-scroll-region");
        await scroller.evaluate((element) => element.scrollTo({ top: 520 }));
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

        const metrics = await page.evaluate(() => {
            const topbarElement = document.querySelector("[data-testid='dashboard-topbar']");
            const scrollRegionElement = document.querySelector("[data-testid='dashboard-scroll-region']");
            const cards = Array.from(document.querySelectorAll<HTMLElement>("[data-entry-id]"));
            const topbar = topbarElement?.getBoundingClientRect();
            const scrollRegion = scrollRegionElement?.getBoundingClientRect();
            if (!topbar || !scrollRegion || !scrollRegionElement || cards.length === 0) {
                throw new Error("Dashboard layout markers not found");
            }

            const firstCard = cards[0].getBoundingClientRect();
            const firstRowCards = cards
                .map((card) => card.getBoundingClientRect())
                .filter((card) => Math.abs(card.top - firstCard.top) < 2);
            const style = getComputedStyle(scrollRegionElement);
            const contentRight = scrollRegion.right - Number.parseFloat(style.paddingRight);

            return {
                firstRowCardWidth: firstCard.width,
                firstRowRightGap: contentRight - Math.max(...firstRowCards.map((card) => card.right)),
                scrollRegionTop: scrollRegion.top,
                topbarBottom: topbar.bottom,
                topbarTop: topbar.top
            };
        });

        expect(Math.abs(metrics.topbarTop)).toBeLessThanOrEqual(1);
        expect(metrics.scrollRegionTop).toBeGreaterThanOrEqual(metrics.topbarBottom - 1);
        expect(metrics.firstRowCardWidth).toBeGreaterThan(200);
        expect(metrics.firstRowRightGap).toBeLessThanOrEqual(12);
    });

    test("new entries are discarded when image selection is cancelled", async ({ page, context }) => {
        await seedUsers([{
            email: "staged-entry@e2e.test",
            name: "Staged Entry",
            queueSettings: { enabled: true },
            categories: [{ name: "Books" }]
        }]);
        await signInViaApi(context, "staged-entry@e2e.test");
        await gotoApp(page);

        const draft = await openDesktopNewEntry(page);
        await draft.fill("Dune");
        await draft.press("Enter");
        await expect(page.getByRole("button", { name: "Cancel entry" })).toBeVisible();
        await page.getByRole("button", { name: "Cancel entry" }).click();
        await expect(page.getByRole("button", { name: "Cancel entry" })).toBeHidden({ timeout: 15_000 });

        await openQueueWorkspace(page);
        await expect(page.getByText("Queue Empty")).toBeVisible();
    });

    test("clearing entry search restores the previous list scroll position", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "search-scroll@e2e.test",
            name: "Search Scroll",
            categories: [{
                name: "Long Search List",
                entries: Array.from({ length: 45 }, (_, index) => `Scroll Item ${index + 1}`)
            }]
        }]);
        await signInViaApi(context, "search-scroll@e2e.test");
        await gotoApp(page);
        await expect(page.getByText("#1 Scroll Item 1")).toBeVisible();

        const scroller = page.getByTestId("dashboard-scroll-region");
        await scroller.evaluate((element) => element.scrollTo({ top: 720 }));
        const originalTop = await scroller.evaluate((element) => element.scrollTop);
        expect(originalTop).toBeGreaterThan(300);

        const topbar = page.getByTestId("dashboard-topbar");
        await topbar.getByLabel("Search entries").fill("Scroll Item 44");
        await expect(page.getByText("#44 Scroll Item 44")).toBeVisible();
        await topbar.getByLabel("Search entries").fill("");

        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(originalTop - 80);
    });

    test("filtered entry menu can jump to the result in the full list", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "search-jump@e2e.test",
            name: "Search Jump",
            categories: [{
                name: "Jump List",
                entries: Array.from({ length: 45 }, (_, index) => `Jump Item ${index + 1}`)
            }]
        }]);
        await signInViaApi(context, "search-jump@e2e.test");
        await gotoApp(page);

        const scroller = page.getByTestId("dashboard-scroll-region");
        const topbar = page.getByTestId("dashboard-topbar");
        await topbar.getByLabel("Search entries").fill("Jump Item 44");
        await expect(page.locator("[data-entry-id]")).toHaveCount(1);

        const targetCard = page.locator("[data-entry-id]", { hasText: "#44 Jump Item 44" }).first();
        await targetCard.click({ button: "right" });
        await page.getByRole("menuitem", { name: "Show in Full List" }).click();

        await expect(topbar.getByLabel("Search entries")).toHaveValue("");
        await expect(page.locator("[data-entry-id]")).toHaveCount(45);
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(300);
        await expect.poll(async () => targetCard.evaluate((card) => {
            const scrollerElement = document.querySelector("[data-testid='dashboard-scroll-region']");
            const scrollerBox = scrollerElement?.getBoundingClientRect();
            const cardBox = card.getBoundingClientRect();
            return Boolean(scrollerBox && cardBox.top >= scrollerBox.top && cardBox.bottom <= scrollerBox.bottom);
        })).toBe(true);
        await expect.poll(() => targetCard.evaluate((card) => card.className.includes("ring-2"))).toBe(true);

        await topbar.getByLabel("Search entries").fill("Jump Item 36");
        await expect(page.locator("[data-entry-id]")).toHaveCount(1);
        const doubleClickTarget = page.locator("[data-entry-id]", { hasText: "#36 Jump Item 36" }).first();
        await doubleClickTarget.getByText("#36 Jump Item 36").dblclick();
        await expect(page.getByLabel("Rename Jump Item 36")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(topbar.getByLabel("Search entries")).toHaveValue("Jump Item 36");
        await doubleClickTarget.getByTestId("entry-poster").dblclick();

        await expect(topbar.getByLabel("Search entries")).toHaveValue("");
        await expect(page.locator("[data-entry-id]")).toHaveCount(45);
        await expect.poll(async () => doubleClickTarget.evaluate((card) => {
            const scrollerElement = document.querySelector("[data-testid='dashboard-scroll-region']");
            const scrollerBox = scrollerElement?.getBoundingClientRect();
            const cardBox = card.getBoundingClientRect();
            return Boolean(scrollerBox && cardBox.top >= scrollerBox.top && cardBox.bottom <= scrollerBox.bottom);
        })).toBe(true);
    });

    test("entry date filter and category stats use added dates", async ({
        page,
        context
    }) => {
        const today = currentDateTimestamp();
        const oldDate = Date.UTC(new Date().getFullYear() - 1, 0, 15);
        await seedUsers([{
            email: "dates@e2e.test",
            name: "Date Tester",
            categories: [{
                name: "Dates",
                entries: [
                    { name: "Today Pick", createdAt: today },
                    { name: "Recent Pick", createdAt: today - (3 * DAY_MS) },
                    { name: "Month Pick", createdAt: today - (20 * DAY_MS) },
                    { name: "Old Pick", createdAt: oldDate }
                ]
            }]
        }]);
        await signInViaApi(context, "dates@e2e.test");
        await gotoApp(page);

        const topbar = page.getByTestId("dashboard-topbar");
        await expect(page.getByRole("heading", { name: "Dates" })).toBeVisible();
        await expect(page.locator("[data-entry-id]")).toHaveCount(4);

        await topbar.getByLabel("Date added filter").click();
        await page.getByRole("option", { name: "Last 7 days" }).click();
        await expect(page.locator("[data-entry-id]")).toHaveCount(2);
        await expect(page.getByText("#1 Today Pick")).toBeVisible();
        await expect(page.getByText("#2 Recent Pick")).toBeVisible();
        await expect(page.getByText("Month Pick")).toBeHidden();

        await topbar.getByLabel("Date added filter").click();
        await page.getByRole("option", { name: "Custom range" }).click();
        await topbar.getByLabel("Date added from").fill(dateInputValue(oldDate));
        await topbar.getByLabel("Date added to").fill(dateInputValue(oldDate));
        await expect(page.locator("[data-entry-id]")).toHaveCount(1);
        await expect(page.getByText("#4 Old Pick")).toBeVisible();
        await expect(page.getByText("Today Pick")).toBeHidden();

        await topbar.getByLabel("Open category stats").click();
        const stats = page.getByRole("dialog", { name: "Dates Stats" });
        await expect(stats.getByText("Total entries")).toBeVisible();
        await expect(stats.getByText("Added today")).toBeVisible();
        await expect(stats.getByText("Added last 7 days")).toBeVisible();
        await expect(stats.getByText("Added last 30 days")).toBeVisible();
        await expect(stats.locator("dt", { hasText: "Total entries" }).locator("xpath=following-sibling::dd").getByText("4", { exact: true })).toBeVisible();
        await expect(stats.locator("dt", { hasText: "Added today" }).locator("xpath=following-sibling::dd").getByText("1", { exact: true })).toBeVisible();
        await expect(stats.locator("dt", { hasText: "Added last 7 days" }).locator("xpath=following-sibling::dd").getByText("2", { exact: true })).toBeVisible();
        await expect(stats.locator("dt", { hasText: "Added last 30 days" }).locator("xpath=following-sibling::dd").getByText("3", { exact: true })).toBeVisible();
    });

    test("desktop rail stays fixed while shelves scroll and Queue remains separate", async ({
        page,
        context
    }) => {
        const renderErrors: string[] = [];
        page.on("console", (message) => {
            if (message.type() === "error" && /Maximum update depth/.test(message.text())) {
                renderErrors.push(message.text());
            }
        });
        await page.setViewportSize({ width: 1000, height: 520 });
        await seedUsers([{
            email: "short-sidebar@e2e.test",
            name: "Short Sidebar",
            queueSettings: {
                enabled: true,
                promptForMissingImages: false
            },
            categories: [
                { name: "Books", entries: ["Dune", "Hyperion"] },
                { name: "Movies", entries: ["Arrival", "Heat"] },
                { name: "Shows", entries: ["Severance", "Andor"] },
                { name: "Games", entries: ["Celeste", "Hades"] }
            ],
            queuedEntries: [
                { categoryName: "Books", name: "Foundation", createdAt: 1 },
                { categoryName: "Movies", name: "Memento", createdAt: 2 },
                { categoryName: "Shows", name: "Dark", createdAt: 3 }
            ]
        }]);
        await signInViaApi(context, "short-sidebar@e2e.test");
        await gotoApp(page);

        const sidebar = page.getByTestId("dashboard-sidebar");
        const categoryPanel = page.getByTestId("category-panel");
        const metrics = await sidebar.evaluate((element) => ({
            clientHeight: element.clientHeight,
            overflowY: getComputedStyle(element).overflowY,
            scrollHeight: element.scrollHeight
        }));
        const categoryMetrics = await categoryPanel.evaluate((element) => ({
            clientHeight: element.clientHeight,
            overflowY: getComputedStyle(element).overflowY,
            scrollHeight: element.scrollHeight
        }));
        const sidebarBox = await sidebar.boundingBox();
        const categoryBox = await categoryPanel.boundingBox();

        expect(metrics.overflowY).toBe("hidden");
        expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight + 1);
        expect(categoryMetrics.overflowY).toBe("auto");
        expect(categoryMetrics.scrollHeight).toBeGreaterThanOrEqual(categoryMetrics.clientHeight);
        expect((categoryBox?.y ?? 0) + (categoryBox?.height ?? 0)).toBeLessThanOrEqual(
            (sidebarBox?.y ?? 0) + (sidebarBox?.height ?? 0)
        );
        await openQueueWorkspace(page);
        await expect(page.getByTestId("queue-panel")).toBeVisible();
        expect(renderErrors).toEqual([]);
    });

    test("repair mode starts, skips, survives reload, and cancels", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "repair-loop@e2e.test",
            name: "Repair Loop",
            queueSettings: {
                enabled: false,
                promptForMissingImages: false
            },
            categories: [{ name: "Movies", entries: ["Alpha", "Beta", "Gamma", "Delta"] }]
        }]);
        await signInViaApi(context, "repair-loop@e2e.test");
        await gotoApp(page);

        const categoryPanel = page.getByTestId("category-panel");
        await categoryPanel.getByRole("button", { name: "Select", exact: true }).click();
        await categoryPanel.getByRole("button", { name: "Select all" }).click();
        await categoryPanel.getByRole("button", { name: "Repair selected" }).click();
        await expect(page.getByTestId("repair-rank-panel")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole("button", { name: "Add entry", exact: true })).toBeVisible();

        const omegaEntry = await openDesktopNewEntry(page);
        await omegaEntry.fill("Omega");
        await omegaEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        await expect(page.getByText("Queued Omega for ranking.")).toBeVisible();
        await expect(page.getByRole("button", { name: /^Queue\s+1$/ })).toBeVisible();
        await expect(page.getByTestId("repair-rank-panel")).toBeVisible();

        await page.getByRole("button", { name: "Skip" }).click();
        await expect(page.getByTestId("repair-rank-panel")).toBeVisible({ timeout: 15_000 });

        await gotoApp(page);
        await expect(page.getByTestId("repair-rank-panel")).toBeVisible({ timeout: 15_000 });

        await page.getByRole("button", { name: "Exit Repair Mode" }).click();
        await expect(page.getByTestId("repair-rank-panel")).toBeHidden({ timeout: 15_000 });
        await expect(page.getByRole("button", { name: "Add entry", exact: true })).toBeVisible();
    });

    test("category selection supports scoped repair and batch rerank actions", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "category-batch@e2e.test",
            name: "Category Batch",
            queueSettings: {
                enabled: false,
                promptForMissingImages: false
            },
            categories: [
                { name: "Books", entries: ["Dune", "Foundation"] },
                { name: "Movies", entries: ["Arrival", "Heat", "Memento"] },
                { name: "Music", entries: ["Blue", "Kind of Blue"] }
            ]
        }]);
        await signInViaApi(context, "category-batch@e2e.test");
        await gotoApp(page);

        const categoryPanel = page.getByTestId("category-panel");
        await categoryPanel.getByRole("button", { name: "Select", exact: true }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Books" }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Movies" }).click();
        await expect(categoryPanel.getByText("2 selected")).toBeVisible();

        await categoryPanel.getByRole("button", { name: "Repair selected" }).click();
        await expect(page.getByTestId("repair-rank-panel")).toBeVisible({ timeout: 15_000 });
        await page.getByRole("button", { name: "Exit Repair Mode" }).click();

        await categoryPanel.getByRole("button", { name: "Select", exact: true }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Books" }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Movies" }).click();
        await categoryPanel.getByRole("button", { name: "Show", exact: true }).click();
        await expect(page.getByText("Showing 2 selected categories on your profile.")).toBeVisible();
        await categoryPanel.getByRole("button", { name: "Done" }).click();

        await page.locator("[data-category-id]").filter({ hasText: "Books" }).click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Hide from Profile" })).toBeVisible();
        await page.keyboard.press("Escape");

        await categoryPanel.getByRole("button", { name: "Select", exact: true }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Books" }).click();
        await categoryPanel.getByRole("checkbox", { name: "Select category Movies" }).click();
        await categoryPanel.getByRole("button", { name: "Move to queue" }).click();

        await expect(page.getByRole("alertdialog")).toContainText("Rerank 2 categories?");
        await expect(page.getByRole("alertdialog")).toContainText("5 entries");
        await page.getByRole("button", { name: "Move to Queue" }).click();

        await expect(page.getByText("Moved 5 ranked entries to the queue.")).toBeVisible({ timeout: 15_000 });
        await expect(categoryPanel.getByRole("button", { name: /Books · 0/ })).toBeVisible();
        await expect(categoryPanel.getByRole("button", { name: /Movies · 0/ })).toBeVisible();
        await expect(page.getByRole("button", { name: "Queue 5", exact: true })).toBeVisible();
        await expect(categoryPanel.getByRole("button", { name: /Music · 2/ })).toBeVisible();
    });

    test("repair anomaly enters local repair and active choices expose metadata actions", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "repair-anomaly@e2e.test",
            name: "Repair Anomaly",
            queueSettings: {
                enabled: false,
                promptForMissingImages: false
            },
            categories: [{ name: "Movies", entries: ["Alpha", "Beta", "Gamma", "Delta"] }]
        }]);
        await signInViaApi(context, "repair-anomaly@e2e.test");
        await gotoApp(page);

        await page.locator("[data-category-id]").filter({ hasText: "Movies" }).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Repair This Category" }).click();
        const repairPanel = page.getByTestId("repair-rank-panel");
        await expect(repairPanel).toBeVisible({ timeout: 15_000 });

        await clickLowerRankedRepairChoice(repairPanel, ["Alpha", "Beta", "Gamma", "Delta"]);
        const localRepairPanel = page.locator('[data-testid="repair-rank-panel"][data-phase="local_repair"], [data-testid="repair-rank-panel"][data-phase="binary_repair"]');
        await expect(localRepairPanel).toBeVisible({ timeout: 15_000 });

        await expect(localRepairPanel.getByRole("button", { name: /^Actions for / })).toHaveCount(2);
        await localRepairPanel.getByRole("button", { name: /^Actions for / }).first().click();
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: /Pick Image|Change Image/ })).toBeEnabled();
        await page.keyboard.press("Escape");
        await localRepairPanel.locator("article").first().click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: /Pick Image|Change Image/ })).toBeEnabled();
        await page.keyboard.press("Escape");

        await page.getByRole("button", { name: "Exit Repair Mode" }).click();
        await expect(localRepairPanel).toBeHidden({ timeout: 15_000 });
    });

    test("repair mode can undo the previous match", async ({
        page,
        context
    }) => {
        await seedUsers([{
            email: "repair-undo@e2e.test",
            name: "Repair Undo",
            queueSettings: {
                enabled: false,
                promptForMissingImages: false
            },
            categories: [{ name: "Movies", entries: ["Alpha", "Beta", "Gamma", "Delta"] }]
        }]);
        await signInViaApi(context, "repair-undo@e2e.test");
        await gotoApp(page);

        await page.locator("[data-category-id]").filter({ hasText: "Movies" }).click({ button: "right" });
        await page.getByRole("menuitem", { name: "Repair This Category" }).click();
        const panel = page.getByTestId("repair-rank-panel");
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect(panel).toHaveAttribute("data-comparison-count", "0");

        await clickLowerRankedRepairChoice(panel, ["Alpha", "Beta", "Gamma", "Delta"]);
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeVisible({ timeout: 15_000 });
        await page.getByRole("button", { name: "Undo Last Match" }).click();

        await expect(page.getByTestId("repair-rank-panel")).toBeVisible({ timeout: 15_000 });
        await expect(panel).toHaveAttribute("data-comparison-count", "0");
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeHidden();
    });

    test("create a category and add the first entry @smoke", async ({ page, context }) => {
        await seedUsers([{ email: RANKER.email, name: RANKER.name }]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);

        const categoryDialog = await openNewCategoryDialog(page);
        await categoryDialog.getByPlaceholder("New category").fill("Books");
        await categoryDialog.getByPlaceholder("New category").press("Enter");
        await expect(page.getByRole("heading", { name: "Books" })).toBeVisible();

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Dune");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        await expect(page.getByText("#1 Dune")).toBeVisible();
    });

    test("new entry ranked via binary matchups lands at #1 when it always wins @smoke", async ({
        page,
        context
    }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);
        await expect(page.getByText("#1 Alpha")).toBeVisible();

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);

        await expect(activeRanking(page)).toBeVisible({ timeout: 15_000 });
        await winMatchups(page, "Zeta");

        await expect(page.getByText("#1 Zeta")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText("#2 Alpha")).toBeVisible();
        await expect(page.getByText("#4 Gamma")).toBeVisible();
    });

    test("ranking can undo the previous in-progress match", async ({
        page,
        context
    }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        const panel = page.getByTestId("binary-rank-panel");
        await expect(panel).toBeVisible({ timeout: 15_000 });
        await expect(panel).toHaveAttribute("data-comparison-count", "0");
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeHidden();

        await page.getByRole("button", { name: /^Zeta\b/ }).click();
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeVisible({ timeout: 15_000 });
        await expect(panel).toHaveAttribute("data-comparison-count", "1");

        await page.getByRole("button", { name: "Undo Last Match" }).click();
        await expect(panel).toHaveAttribute("data-comparison-count", "0", { timeout: 15_000 });
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeHidden();
        await expect(page.getByRole("button", { name: /^Zeta\b/ })).toBeVisible();
    });

    test("ranking undo handles large categories without exceeding D1 variable limits", async ({
        page,
        context
    }) => {
        const largeEntries = Array.from({ length: 125 }, (_, index) =>
            `Entry ${String(index + 1).padStart(3, "0")}`
        );
        await seedUsers([{
            email: "large-undo@e2e.test",
            name: "Large Undo",
            categories: [{ name: "Movies", entries: largeEntries }]
        }]);
        await signInViaApi(context, "large-undo@e2e.test");
        await gotoApp(page);

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        const panel = page.getByTestId("binary-rank-panel");
        await expect(panel).toBeVisible({ timeout: 15_000 });

        await page.getByRole("button", { name: /^Zeta\b/ }).click();
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeVisible({ timeout: 15_000 });
        await page.getByRole("button", { name: "Undo Last Match" }).click();

        await expect(panel).toHaveAttribute("data-comparison-count", "0", { timeout: 15_000 });
        await expect(page.getByRole("button", { name: "Undo Last Match" })).toBeHidden();
        await expect(page.getByRole("button", { name: /^Zeta\b/ })).toBeVisible();
    });

    test("matchups omit headings throughout placement checks and local repair", async ({
        page,
        context
    }) => {
        const email = "phase-display@e2e.test";
        await seedUsers([{
            email,
            name: "Phase Display",
            categories: [{ name: "Movies", entries: ["Alpha", "Beta", "Gamma"] }]
        }]);
        await signInViaApi(context, email);
        await gotoApp(page);

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);

        const binaryPanel = rankingPanel(page, "Binary Rank");
        await expect(binaryPanel).toBeVisible({ timeout: 15_000 });
        await expect(binaryPanel.getByRole("heading")).toHaveCount(0);
        await expect(binaryPanel).not.toHaveClass(/shadow-panel|bg-\[#201e19\]/);

        await forceRankingDisplayPhase(page, email, "placement_check");
        await gotoApp(page);
        const placementPanel = rankingPanel(page, "Placement Check");
        await expect(placementPanel).toBeVisible();
        await expect(placementPanel.getByRole("heading")).toHaveCount(0);
        await expect(placementPanel.getByText(/Range \d+-\d+/)).toBeHidden();

        await forceRankingDisplayPhase(page, email, "local_repair");
        await gotoApp(page);
        const repairPanel = rankingPanel(page, "Local Repair");
        await expect(repairPanel).toBeVisible();
        await expect(repairPanel.getByRole("heading")).toHaveCount(0);
        await expect(repairPanel.getByText(/Range \d+-\d+/)).toBeHidden();
    });

    test("matchup choices stay separated and fit desktop, short, and mobile screens", async ({ page, context }, testInfo) => {
        await seedUsers([{
            email: "matchup-layout@e2e.test", name: "Matchup Layout",
            queueSettings: { enabled: true, promptForMissingImages: false },
            categories: [{ name: "Books", entries: [
                { name: "Alpha", imageKey: "layout-alpha.webp" },
                { name: "Beta", imageKey: "layout-beta.webp" }
            ] }],
            queuedEntries: [{ categoryName: "Books", name: "Gamma", imageKey: "layout-gamma.webp" }]
        }]);
        await signInViaApi(context, "matchup-layout@e2e.test");
        await page.route("**/api/images/**", (route) => route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 500"><rect width="400" height="500" fill="#46566b"/><rect x="25" y="25" width="350" height="450" rx="5" fill="none" stroke="#d8ae5e" stroke-width="2"/><text x="200" y="250" text-anchor="middle" fill="#f5f0e7" font-size="32">Book cover</text></svg>'
        }));
        await gotoApp(page);
        await openQueueWorkspace(page);
        await page.getByRole("button", { name: "Rank Queue", exact: true }).click();
        const panel = activeRanking(page);
        await expect(panel).toBeVisible();
        await expect(panel.getByRole("heading")).toHaveCount(0);
        for (const viewport of [{ width: 1440, height: 900 }, { width: 1100, height: 600 }, { width: 390, height: 844 }, { width: 650, height: 390 }]) {
            await page.setViewportSize(viewport);
            await page.mouse.move(0, 0);
            await expect.poll(async () => {
                const cards = await panel.getByTestId("ranking-choice-card").all();
                if (cards.length !== 2) return false;
                if (!(await Promise.all(cards.map((card) => card.evaluate((element) => element.scrollWidth <= element.clientWidth)))).every(Boolean)) return false;
                const [left, right, vs, firstListEntry] = await Promise.all([
                    cards[0].boundingBox(), cards[1].boundingBox(), panel.getByTestId("matchup-vs").boundingBox(),
                    page.locator("[data-entry-id]").first().boundingBox()
                ]);
                return Boolean(left && right && vs && firstListEntry && Math.abs(left.y - right.y) < 2 &&
                    left.x + left.width < vs.x && vs.x + vs.width < right.x &&
                    left.y + left.height <= viewport.height && right.y + right.height <= viewport.height &&
                    right.x + right.width <= viewport.width &&
                    firstListEntry.y - Math.max(left.y + left.height, right.y + right.height) >= 30);
            }).toBe(true);
            for (const theme of ["light", "dark"]) {
                await page.evaluate((dark) => document.documentElement.classList.toggle("dark", dark), theme === "dark");
                await page.screenshot({ path: testInfo.outputPath(`matchup-${viewport.width}-${theme}.png`), animations: "disabled" });
            }
        }
    });

    test("profile navigation during ranking preserves the active session", async ({
        page,
        context
    }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        await expect(activeRanking(page)).toBeVisible({ timeout: 15_000 });

        await page.getByTestId("dashboard-sidebar").getByRole("button", { name: /Ranker/ }).click();
        await expect(page).toHaveURL(/\/u\/ranker/);
        await expect(page.getByRole("heading", { name: "Ranker" })).toBeVisible();

        await gotoApp(page);
        await expect(activeRanking(page)).toBeVisible({ timeout: 15_000 });
        await expect(page.getByRole("button", { name: /^Zeta\b/ })).toBeVisible();
        await winMatchups(page, "Zeta");
        await expect(page.getByText("#1 Zeta")).toBeVisible({ timeout: 15_000 });
    });

    test("entry metadata actions stay available while ranking but order actions stay locked", async ({
        page,
        context
    }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);

        const newEntry = await openDesktopNewEntry(page);
        await newEntry.fill("Zeta");
        await newEntry.press("Enter");
        await finalizeNewEntryWithoutImage(page);
        await expect(activeRanking(page)).toBeVisible({ timeout: 15_000 });

        await page.getByRole("button", { name: /^Zeta\b/ }).click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Pick Image" })).toBeEnabled();
        await page.getByRole("menuitem", { name: "Rename" }).click();
        await page.getByLabel("Rename Zeta").fill("Zeta Prime");
        await page.getByRole("button", { name: "Save", exact: true }).click();

        await expect(page.getByRole("button", { name: /^Zeta Prime\b/ })).toBeVisible({ timeout: 15_000 });
        await page.getByText("#1 Alpha").click({ button: "right" });
        await expect(page.getByRole("menuitem", { name: "Rename" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Pick Image" })).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Rerank" })).toHaveAttribute("aria-disabled", "true");
        await expect(page.getByRole("menuitem", { name: "Change Category" })).toHaveAttribute("aria-disabled", "true");
        await expect(page.getByRole("menuitem", { name: "Delete" })).toHaveAttribute("aria-disabled", "true");

        await page.getByRole("menuitem", { name: "Rename" }).click();
        await page.getByLabel("Rename Alpha").fill("Alpha Prime");
        await page.getByRole("button", { name: "Save", exact: true }).click();

        await expect(page.getByText("#1 Alpha Prime")).toBeVisible({ timeout: 15_000 });
        await expect(activeRanking(page)).toBeVisible();
    });

    test("deleted entry can be restored via the undo toast", async ({ page, context }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);
        await expect(page.getByText("#1 Alpha")).toBeVisible();

        await page.getByText("#1 Alpha").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Delete" }).click();

        await expect(page.getByText("Deleted Alpha.")).toBeVisible();
        await expect(page.getByText("#1 Alpha")).toBeHidden();

        await page.getByRole("button", { name: "Undo" }).click();
        await expect(page.getByText("Restored Alpha.")).toBeVisible({ timeout: 15_000 });
        await expect(page.getByText("#1 Alpha")).toBeVisible();
    });

    test("entries can be renamed from the context menu", async ({ page, context }) => {
        await seedUsers([RANKER]);
        await signInViaApi(context, RANKER.email);
        await gotoApp(page);
        await expect(page.getByText("#2 Beta")).toBeVisible();

        await page.getByText("#2 Beta").click({ button: "right" });
        await page.getByRole("menuitem", { name: "Rename" }).click();
        await page.getByLabel("Rename Beta").fill("Beta Prime");
        await page.getByRole("button", { name: "Save" }).click();

        await expect(page.getByText("#2 Beta Prime")).toBeVisible({ timeout: 15_000 });
    });
});
