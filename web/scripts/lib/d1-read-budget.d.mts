export interface ReadBudgetStats {
    maxRowsRead: number;
    rowsRead: number;
    rowsWritten: number;
    statements: number;
    largestStatementReads: number;
    metadataComplete: boolean;
}
export class ReadBudgetExceeded extends Error {
    constructor(stats: ReadBudgetStats);
    code: string;
}
export function createReadBudgetDb(source: D1Database, maxRowsRead?: number): {
    db: D1Database;
    stats: ReadBudgetStats;
    assertAvailable(): void;
};
