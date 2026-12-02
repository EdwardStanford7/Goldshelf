export class ReadBudgetExceeded extends Error {
    constructor(stats) {
        super(`D1 read budget reached (${stats.rowsRead}/${stats.maxRowsRead} rows). No further database requests will be sent; resume with the saved report.`);
        this.name = "ReadBudgetExceeded";
        this.code = "D1_READ_BUDGET_EXCEEDED";
    }
}

/** A query can exceed the remaining allowance; D1 reports its cost afterward.
 * Serial dispatch prevents queued/concurrent requests from overshooting as well.
 * Atomic batches finish together, and their committed results remain reportable. */
export function createReadBudgetDb(source, maxRowsRead = 100_000) {
    if (!Number.isSafeInteger(maxRowsRead) || maxRowsRead < 1) throw new Error("Read budget must be a positive safe integer");
    const stats = { maxRowsRead, rowsRead: 0, rowsWritten: 0, statements: 0, largestStatementReads: 0, metadataComplete: true };
    const originals = new WeakMap();
    let tail = Promise.resolve();
    let accountingError;
    function assertAvailable() {
        if (accountingError) throw accountingError;
        if (stats.rowsRead >= maxRowsRead) throw new ReadBudgetExceeded(stats);
    }
    function account(result) {
        for (const item of Array.isArray(result) ? result : [result]) {
            stats.statements++;
            const reads = item?.meta?.rows_read;
            const writes = item?.meta?.rows_written;
            if (!Number.isSafeInteger(reads) || reads < 0 || !Number.isSafeInteger(writes) || writes < 0) {
                stats.metadataComplete = false;
                accountingError = new Error("D1 did not return usable read/write counts. Stopping before another database request.");
                continue;
            }
            stats.rowsRead += reads;
            stats.rowsWritten += writes;
            stats.largestStatementReads = Math.max(stats.largestStatementReads, reads);
        }
    }
    function request(work) {
        const pending = tail.then(async () => {
            assertAvailable();
            let result;
            try { result = await work(); }
            catch (error) {
                stats.metadataComplete = false;
                accountingError = new Error("A D1 request failed without row-count metadata. Stopping further requests.", { cause: error });
                throw error;
            }
            account(result);
            return result;
        });
        tail = pending.catch(() => {});
        return pending;
    }
    function wrap(statement) {
        const proxy = new Proxy(statement, { get(target, key) {
            if (key === "bind") return (...args) => wrap(target.bind(...args));
            if (key === "all" || key === "run") return (...args) => request(() => target[key](...args));
            if (key === "first") return async (column) => {
                const result = await request(() => target.all());
                const row = result.results[0];
                return column === undefined ? row ?? null : row?.[column] ?? null;
            };
            if (key === "raw") return () => { throw new Error("Use all() so migration reads can be accounted for"); };
            const value = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
        } });
        originals.set(proxy, statement);
        return proxy;
    }
    const db = new Proxy(source, { get(target, key) {
        if (key === "prepare") return (sql) => wrap(target.prepare(sql));
        if (key === "batch") return (statements) => request(() => target.batch(statements.map((s) => originals.get(s) ?? s)));
        if (["exec", "dump", "withSession"].includes(key)) return () => { throw new Error("Use prepared statements on the budgeted database; wrap a session before creating the budget"); };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
    } });
    return { db, stats, assertAvailable };
}
