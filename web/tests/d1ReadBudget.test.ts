import { describe, expect, it } from "vitest";
import { createReadBudgetDb, ReadBudgetExceeded } from "../scripts/lib/d1-read-budget.mjs";

function fixture(costs: Array<number | null>) {
    const calls: string[] = [];
    const source = {
        prepare(sql: string) {
            const statement = {
                bind() { return statement; },
                async all() {
                    calls.push(sql);
                    const reads = costs.shift();
                    return { results: [{ n: 7 }], meta: reads === null ? {} : { rows_read: reads, rows_written: 1 } };
                },
                async run() { return statement.all(); }
            };
            return statement;
        },
        async batch(statements: Array<{ all(): Promise<unknown> }>) { return Promise.all(statements.map((s) => s.all())); }
    } as unknown as D1Database;
    return { source, calls };
}

describe("migration D1 read budget", () => {
    it("serializes concurrent requests and stops dispatch after reaching the threshold", async () => {
        const f = fixture([70, 40, 1]);
        const { db, stats } = createReadBudgetDb(f.source, 100);
        const results = await Promise.allSettled(["first", "second", "third"].map((q) => db.prepare(q).all()));
        expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
        expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(ReadBudgetExceeded);
        expect(f.calls).toEqual(["first", "second"]);
        expect(stats).toMatchObject({ rowsRead: 110, rowsWritten: 2, statements: 2, largestStatementReads: 70, metadataComplete: true });
    });
    it("accounts for every statement in an atomic batch and returns its committed results", async () => {
        const f = fixture([20, 30, 50, 1]);
        const { db, stats } = createReadBudgetDb(f.source, 90);
        const committed = await db.batch(["a", "b", "c"].map((q) => db.prepare(q).bind("value")));
        expect(committed).toHaveLength(3);
        expect(stats.rowsRead).toBe(100);
        expect(stats.statements).toBe(3);
        await expect(db.prepare("blocked").run()).rejects.toBeInstanceOf(ReadBudgetExceeded);
        expect(f.calls).toEqual(["a", "b", "c"]);
    });
    it("accounts for first() without bypassing result metadata", async () => {
        const f = fixture([15]);
        const { db, stats } = createReadBudgetDb(f.source, 15);
        expect(await db.prepare("lookup").first("n")).toBe(7);
        expect(stats.rowsRead).toBe(15);
        await expect(db.prepare("blocked").all()).rejects.toBeInstanceOf(ReadBudgetExceeded);
        expect(f.calls).toEqual(["lookup"]);
    });
    it("stops further requests when D1 omits cost metadata, retaining committed results", async () => {
        const f = fixture([null, 1]);
        const { db, stats } = createReadBudgetDb(f.source);
        expect((await db.prepare("committed").all()).results).toHaveLength(1);
        expect(stats.metadataComplete).toBe(false);
        await expect(db.prepare("blocked").all()).rejects.toThrow("read/write counts");
        expect(f.calls).toEqual(["committed"]);
    });
    it("stops after failed requests whose row cost cannot be measured", async () => {
        let calls = 0;
        const source = { prepare: () => ({ all: async () => { calls++; throw new Error("D1 unavailable"); } }) } as unknown as D1Database;
        const { db, stats } = createReadBudgetDb(source);
        await expect(db.prepare("first").all()).rejects.toThrow("D1 unavailable");
        await expect(db.prepare("blocked").all()).rejects.toThrow("Stopping further requests");
        expect(calls).toBe(1);
        expect(stats.metadataComplete).toBe(false);
    });
    it.each([0, -1, NaN, Infinity, 1.5])("rejects an invalid budget: %s", (limit) => {
        expect(() => createReadBudgetDb(fixture([]).source, limit)).toThrow("positive safe integer");
    });
});
