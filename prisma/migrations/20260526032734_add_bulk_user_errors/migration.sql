-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Benchmark" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
    "type" TEXT NOT NULL DEFAULT 'mutations',
    "queryPageSize" INTEGER NOT NULL DEFAULT 250,
    "productCount" INTEGER NOT NULL,
    "variantsPerProduct" INTEGER NOT NULL,
    "syncCompleted" INTEGER NOT NULL DEFAULT 0,
    "syncTotal" INTEGER NOT NULL,
    "syncErrors" INTEGER NOT NULL DEFAULT 0,
    "syncDuration" INTEGER NOT NULL DEFAULT 0,
    "syncAvgConcurrency" REAL NOT NULL DEFAULT 0,
    "syncThrottles" INTEGER NOT NULL DEFAULT 0,
    "bulkCompleted" INTEGER NOT NULL DEFAULT 0,
    "bulkTotal" INTEGER NOT NULL,
    "bulkStatus" TEXT NOT NULL DEFAULT 'PREPARING',
    "bulkDuration" INTEGER NOT NULL DEFAULT 0,
    "bulkError" TEXT,
    "bulkOperationCount" INTEGER NOT NULL DEFAULT 0,
    "bulkOperations" TEXT NOT NULL DEFAULT '[]',
    "bulkUserErrors" INTEGER NOT NULL DEFAULT 0,
    "bulkUserErrorMessages" TEXT NOT NULL DEFAULT '[]',
    "timeline" TEXT NOT NULL DEFAULT '[]',
    "winner" TEXT NOT NULL DEFAULT 'pending',
    "speedup" REAL NOT NULL DEFAULT 0,
    "autoCleanup" BOOLEAN NOT NULL DEFAULT false,
    "productTag" TEXT NOT NULL DEFAULT '',
    "syncProductIds" TEXT NOT NULL DEFAULT '[]',
    "bulkProductIds" TEXT NOT NULL DEFAULT '[]',
    "cleanupStatus" TEXT NOT NULL DEFAULT 'none',
    "cleanupStartedAt" DATETIME,
    "cleanupFinishedAt" DATETIME,
    "cleanupOperationId" TEXT,
    "cleanupDeletedCount" INTEGER NOT NULL DEFAULT 0,
    "cleanupError" TEXT
);
INSERT INTO "new_Benchmark" ("autoCleanup", "bulkCompleted", "bulkDuration", "bulkError", "bulkOperationCount", "bulkOperations", "bulkProductIds", "bulkStatus", "bulkTotal", "cleanupDeletedCount", "cleanupError", "cleanupFinishedAt", "cleanupOperationId", "cleanupStartedAt", "cleanupStatus", "createdAt", "id", "productCount", "productTag", "queryPageSize", "speedup", "status", "syncAvgConcurrency", "syncCompleted", "syncDuration", "syncErrors", "syncProductIds", "syncThrottles", "syncTotal", "timeline", "type", "updatedAt", "variantsPerProduct", "winner") SELECT "autoCleanup", "bulkCompleted", "bulkDuration", "bulkError", "bulkOperationCount", "bulkOperations", "bulkProductIds", "bulkStatus", "bulkTotal", "cleanupDeletedCount", "cleanupError", "cleanupFinishedAt", "cleanupOperationId", "cleanupStartedAt", "cleanupStatus", "createdAt", "id", "productCount", "productTag", "queryPageSize", "speedup", "status", "syncAvgConcurrency", "syncCompleted", "syncDuration", "syncErrors", "syncProductIds", "syncThrottles", "syncTotal", "timeline", "type", "updatedAt", "variantsPerProduct", "winner" FROM "Benchmark";
DROP TABLE "Benchmark";
ALTER TABLE "new_Benchmark" RENAME TO "Benchmark";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
