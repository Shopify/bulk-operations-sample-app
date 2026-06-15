/*
  Warnings:

  - Added the required column `updatedAt` to the `Benchmark` table without a default value. This is not possible if the table is not empty.

*/
-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_Benchmark" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'running',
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
    "timeline" TEXT NOT NULL DEFAULT '[]',
    "winner" TEXT NOT NULL DEFAULT 'pending',
    "speedup" REAL NOT NULL DEFAULT 0
);
INSERT INTO "new_Benchmark" ("bulkCompleted", "bulkDuration", "bulkError", "bulkOperationCount", "bulkOperations", "bulkStatus", "bulkTotal", "createdAt", "updatedAt", "status", "id", "productCount", "speedup", "syncAvgConcurrency", "syncCompleted", "syncDuration", "syncErrors", "syncThrottles", "syncTotal", "timeline", "variantsPerProduct", "winner") SELECT "bulkCompleted", "bulkDuration", "bulkError", "bulkOperationCount", "bulkOperations", "bulkStatus", "bulkTotal", "createdAt", "createdAt", 'completed', "id", "productCount", "speedup", "syncAvgConcurrency", "syncCompleted", "syncDuration", "syncErrors", "syncThrottles", "syncTotal", "timeline", "variantsPerProduct", "winner" FROM "Benchmark";
DROP TABLE "Benchmark";
ALTER TABLE "new_Benchmark" RENAME TO "Benchmark";
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;
