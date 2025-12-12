/**
 * JSONL processing utilities
 */

import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

export class JSONLHandler {
  /**
   * Stream JSONL data from a URL
   */
  async *streamJSONL(url: string): AsyncIterable<Record<string, unknown>> {
    const response = await fetch(url);

    if (!response.ok || !response.body) {
      throw new Error(`Failed to fetch JSONL: ${response.statusText}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        // Process any remaining data in buffer
        if (buffer.trim()) {
          try {
            yield JSON.parse(buffer);
          } catch {
            // Ignore malformed final line
          }
        }
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      // Process complete lines
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? ""; // Keep last incomplete line in buffer

      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed) {
          try {
            yield JSON.parse(trimmed);
          } catch (error) {
            console.warn(`Failed to parse JSONL line: ${trimmed}`, error);
          }
        }
      }
    }
  }

  /**
   * Write data to JSONL file
   */
  async writeJSONL(
    data: AsyncIterable<Record<string, unknown>> | ReadonlyArray<Record<string, unknown>>
  ): Promise<string> {
    const filename = `bulk-mutation-${randomBytes(8).toString("hex")}.jsonl`;
    const filepath = join(tmpdir(), filename);

    const lines: string[] = [];

    if (Array.isArray(data)) {
      for (const item of data) {
        lines.push(JSON.stringify(item));
      }
    } else {
      for await (const item of data) {
        lines.push(JSON.stringify(item));
      }
    }

    await writeFile(filepath, lines.join("\n"), "utf-8");

    return filepath;
  }
}
