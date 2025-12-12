/**
 * Export result caching for resumable operations
 * Saves bulk export JSONL files locally to avoid redundant API calls
 */

import { readFile, writeFile, readdir, mkdir, unlink } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ResourceType } from "../types/index.js";

/**
 * Metadata about a cached export
 */
export interface CachedExport {
  readonly shop: string;
  readonly resourceType: ResourceType;
  readonly operationId: string;
  readonly objectCount: number;
  readonly exportedAt: string; // ISO timestamp
  readonly url: string; // Original bulk operation URL
  readonly jsonlPath: string; // Local file path
}

/**
 * Manages caching of bulk export results
 */
export class ExportCache {
  private readonly cacheRoot: string;
  private readonly maxAge: number; // milliseconds

  constructor(cacheRoot?: string, maxAgeDays?: number) {
    this.cacheRoot = cacheRoot ?? join(homedir(), ".product-update", "exports");
    this.maxAge = (maxAgeDays ?? 7) * 24 * 60 * 60 * 1000;
  }

  /**
   * Save a bulk export result to cache
   */
  async save(
    shop: string,
    resourceType: ResourceType,
    jsonlUrl: string,
    metadata: {
      operationId: string;
      objectCount: number;
    }
  ): Promise<CachedExport> {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const exportDir = join(this.cacheRoot, shop, resourceType);
    const jsonlPath = join(exportDir, `${timestamp}.jsonl`);
    const metaPath = join(exportDir, `${timestamp}.meta.json`);

    // Ensure directory exists
    await mkdir(exportDir, { recursive: true });

    // Download JSONL from URL
    console.log(`💾 Downloading export data to cache...`);
    const response = await fetch(jsonlUrl);
    if (!response.ok || !response.body) {
      throw new Error(`Failed to download JSONL: ${response.statusText}`);
    }

    // Stream download to file
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let content = "";

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      content += decoder.decode(value, { stream: true });
    }

    await writeFile(jsonlPath, content, "utf-8");

    // Save metadata
    const cachedExport: CachedExport = {
      shop,
      resourceType,
      operationId: metadata.operationId,
      objectCount: metadata.objectCount,
      exportedAt: new Date().toISOString(),
      url: jsonlUrl,
      jsonlPath,
    };

    await writeFile(metaPath, JSON.stringify(cachedExport, null, 2), "utf-8");

    console.log(`✅ Export cached: ${metadata.objectCount} objects`);

    return cachedExport;
  }

  /**
   * Get the most recent cached export for a shop/resource combination
   */
  async getLatest(shop: string, resourceType: ResourceType): Promise<CachedExport | null> {
    const exportDir = join(this.cacheRoot, shop, resourceType);

    try {
      const files = await readdir(exportDir);
      const metaFiles = files.filter((f) => f.endsWith(".meta.json")).sort().reverse();

      if (metaFiles.length === 0) {
        return null;
      }

      // Try most recent first
      for (const metaFile of metaFiles) {
        try {
          const metaPath = join(exportDir, metaFile);
          const content = await readFile(metaPath, "utf-8");
          const cached = JSON.parse(content) as CachedExport;

          // Verify JSONL file exists
          try {
            await readFile(cached.jsonlPath, "utf-8");
            return cached;
          } catch {
            // JSONL file missing, try next
            continue;
          }
        } catch {
          // Metadata file corrupted, try next
          continue;
        }
      }

      return null;
    } catch {
      // Directory doesn't exist or can't be read
      return null;
    }
  }

  /**
   * Validate that a cached export is usable for the current operation
   */
  validate(
    cached: CachedExport,
    targetShop: string,
    targetResource: ResourceType
  ): { valid: boolean; reason?: string } {
    // Check shop match
    if (cached.shop !== targetShop) {
      return { valid: false, reason: `Shop mismatch: cached=${cached.shop}, target=${targetShop}` };
    }

    // Check resource type match
    if (cached.resourceType !== targetResource) {
      return {
        valid: false,
        reason: `Resource mismatch: cached=${cached.resourceType}, target=${targetResource}`,
      };
    }

    // Check age
    const age = Date.now() - new Date(cached.exportedAt).getTime();
    if (age > this.maxAge) {
      const days = Math.floor(age / (24 * 60 * 60 * 1000));
      return { valid: false, reason: `Cache too old: ${days} days` };
    }

    // Check object count
    if (cached.objectCount === 0) {
      return { valid: false, reason: "Export contains no objects" };
    }

    return { valid: true };
  }

  /**
   * Stream JSONL records from a cached export
   */
  async *stream(cached: CachedExport): AsyncIterable<Record<string, unknown>> {
    const fileStream = createReadStream(cached.jsonlPath, "utf-8");
    const rl = createInterface({ input: fileStream });

    for await (const line of rl) {
      const trimmed = line.trim();
      if (trimmed) {
        try {
          yield JSON.parse(trimmed);
        } catch (error) {
          console.warn(`Failed to parse cached JSONL line: ${trimmed}`, error);
        }
      }
    }
  }

  /**
   * List all cached exports
   */
  async list(shop?: string): Promise<CachedExport[]> {
    const results: CachedExport[] = [];

    try {
      const shops = shop
        ? [shop]
        : await readdir(this.cacheRoot).catch(() => [] as string[]);

      for (const shopName of shops) {
        const shopDir = join(this.cacheRoot, shopName);

        try {
          const resources = await readdir(shopDir);

          for (const resourceName of resources) {
            const resourceDir = join(shopDir, resourceName);

            try {
              const files = await readdir(resourceDir);
              const metaFiles = files.filter((f) => f.endsWith(".meta.json"));

              for (const metaFile of metaFiles) {
                try {
                  const metaPath = join(resourceDir, metaFile);
                  const content = await readFile(metaPath, "utf-8");
                  const cached = JSON.parse(content) as CachedExport;
                  results.push(cached);
                } catch {
                  // Skip corrupted metadata
                }
              }
            } catch {
              // Skip unreadable resource dir
            }
          }
        } catch {
          // Skip unreadable shop dir
        }
      }
    } catch {
      // Cache root doesn't exist
    }

    return results.sort((a, b) => b.exportedAt.localeCompare(a.exportedAt));
  }

  /**
   * Clean up old exports (older than maxAge)
   */
  async cleanup(): Promise<number> {
    const allExports = await this.list();
    const now = Date.now();
    let deletedCount = 0;

    for (const cached of allExports) {
      const age = now - new Date(cached.exportedAt).getTime();
      if (age > this.maxAge) {
        try {
          // Delete JSONL file
          await unlink(cached.jsonlPath);

          // Delete metadata file
          const metaPath = cached.jsonlPath.replace(".jsonl", ".meta.json");
          await unlink(metaPath);

          deletedCount++;
        } catch {
          // Ignore deletion errors
        }
      }
    }

    return deletedCount;
  }

  /**
   * Get cache directory path
   */
  getCacheRoot(): string {
    return this.cacheRoot;
  }
}
