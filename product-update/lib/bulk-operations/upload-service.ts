/**
 * Upload service for staged uploads
 */

import { writeFile, unlink, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ShopifyAuth } from "../auth.js";

export class UploadService {
  constructor(
    private readonly auth: ShopifyAuth,
    private readonly forceCanary: boolean = false,
    private readonly debug: boolean = false
  ) {}

  /**
   * Upload JSONL file to staged URL (multipart form)
   */
  async uploadToStaged(
    filepath: string,
    url: string,
    parameters: ReadonlyArray<{ name: string; value: string }>
  ): Promise<void> {
    const formData = new FormData();

    // Add parameters
    for (const param of parameters) {
      formData.append(param.name, param.value);
    }

    // Add file (must be last)
    const fileContent = await readFile(filepath);
    const blob = new Blob([fileContent], { type: "text/jsonl" });
    formData.append("file", blob, "bulk_mutation_input.jsonl");

    const response = await fetch(url, {
      method: "POST",
      body: formData,
    });

    if (!response.ok) {
      throw new Error(`Failed to upload to staged URL: ${response.statusText}`);
    }
  }

  /**
   * Upload JSONL content to staged URL and return the resource URL
   * Used for bulk operations benchmarking
   */
  async uploadToStagedUrl(shop: string, jsonlContent: string): Promise<string> {
    if (this.debug) {
      console.log(`[uploadToStagedUrl] Shop: ${shop}`);
    }

    // Write content to temp file
    const tempFile = join(tmpdir(), `benchmark-${randomBytes(8).toString("hex")}.jsonl`);
    await writeFile(tempFile, jsonlContent);

    try {
      // Get GraphQL client
      const client = await this.auth.getGraphQLClient(shop, this.forceCanary);

      // Get staged upload URL
      const stagedUploadMutation = `
        mutation stagedUploadsCreate($input: [StagedUploadInput!]!) {
          stagedUploadsCreate(input: $input) {
            stagedTargets {
              url
              resourceUrl
              parameters {
                name
                value
              }
            }
            userErrors {
              field
              message
            }
          }
        }
      `;

      const uploadResult = await client.mutate<{
        stagedUploadsCreate: {
          stagedTargets: ReadonlyArray<{
            url: string;
            resourceUrl: string;
            parameters: ReadonlyArray<{ name: string; value: string }>;
          }>;
          userErrors: ReadonlyArray<{ field: readonly string[] | null; message: string }>;
        };
      }>(stagedUploadMutation, {
        input: [
          {
            resource: "BULK_MUTATION_VARIABLES",
            filename: "bulk_mutation_input.jsonl",
            mimeType: "text/jsonl",
            httpMethod: "POST",
          },
        ],
      });

      const { stagedTargets, userErrors } = uploadResult.stagedUploadsCreate;

      if (this.debug) {
        console.log(`[uploadToStagedUrl] Full response:`, JSON.stringify(uploadResult, null, 2));
      }

      if (userErrors.length > 0 || stagedTargets.length === 0) {
        throw new Error(
          userErrors.length > 0
            ? userErrors.map((e) => e.message).join(", ")
            : "No staged upload target returned"
        );
      }

      const target = stagedTargets[0];
      if (!target) {
        throw new Error("No staged upload target available");
      }

      // Extract the "key" parameter which is the stagedUploadPath for bulkOperationRunMutation
      const keyParam = target.parameters.find(p => p.name === "key");
      if (!keyParam) {
        throw new Error("No 'key' parameter found in staged upload response");
      }

      if (this.debug) {
        console.log(`[uploadToStagedUrl] Staged URL: ${target.url}`);
        console.log(`[uploadToStagedUrl] Key (stagedUploadPath): ${keyParam.value}`);
        console.log(`[uploadToStagedUrl] Parameters:`, target.parameters);
      }

      // Upload file
      await this.uploadToStaged(tempFile, target.url, target.parameters);

      // Return the key parameter value, which is what bulkOperationRunMutation expects as stagedUploadPath
      return keyParam.value;
    } finally {
      // Cleanup temp file
      await unlink(tempFile).catch(() => {
        // Ignore cleanup errors
      });
    }
  }
}
