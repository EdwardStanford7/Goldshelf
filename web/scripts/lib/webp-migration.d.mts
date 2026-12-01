export interface ImageOwner { user_id: string; revision: number; }
export function convertibleImageType(input: Buffer): "image/png" | "image/jpeg" | null;
export function imageOwners(db: D1Database, key: string): Promise<ImageOwner[]>;
export function imageMigrationStatements(db: D1Database, oldKey: string, newKey: string, owners: ImageOwner[], timestamp: number): D1PreparedStatement[];
