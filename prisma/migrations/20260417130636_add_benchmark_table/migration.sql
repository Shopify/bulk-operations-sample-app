-- CreateTable
CREATE TABLE "Benchmark" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "productCount" INTEGER NOT NULL,
    "variantsPerProduct" INTEGER NOT NULL,
    "syncCompleted" INTEGER NOT NULL,
    "syncTotal" INTEGER NOT NULL,
    "syncErrors" INTEGER NOT NULL,
    "syncDuration" INTEGER NOT NULL,
    "syncAvgConcurrency" REAL NOT NULL,
    "syncThrottles" INTEGER NOT NULL,
    "bulkCompleted" INTEGER NOT NULL,
    "bulkTotal" INTEGER NOT NULL,
    "bulkStatus" TEXT NOT NULL,
    "bulkDuration" INTEGER NOT NULL,
    "bulkError" TEXT,
    "bulkOperationCount" INTEGER NOT NULL,
    "bulkOperations" TEXT NOT NULL,
    "timeline" TEXT NOT NULL,
    "winner" TEXT NOT NULL,
    "speedup" REAL NOT NULL
);
