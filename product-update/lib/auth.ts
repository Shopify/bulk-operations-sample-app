/**
 * Multi-shop authentication management using @shopify/shopify-api
 */

import { shopifyApi, Session, ApiVersion, LogSeverity } from "@shopify/shopify-api";
import "@shopify/shopify-api/adapters/node";
import type { ShopCredentials } from "../types/index.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Credential storage interface
 * Can be implemented as file-based, env-based, or custom
 */
export interface CredentialStore {
  getCredentials(shop: string): Promise<ShopCredentials | null>;
  setCredentials(shop: string, credentials: ShopCredentials): Promise<void>;
}

/**
 * File-based credential storage
 * Reads from ./credentials.json in the project directory
 */
export class FileCredentialStore implements CredentialStore {
  private readonly credentialsPath: string;
  private credentialsCache: Map<string, ShopCredentials> | null = null;

  constructor(credentialsPath?: string) {
    // Default to credentials.json in the current working directory (product-update folder)
    this.credentialsPath = credentialsPath ?? join(process.cwd(), "credentials.json");
  }

  async getCredentials(shop: string): Promise<ShopCredentials | null> {
    if (!this.credentialsCache) {
      await this.loadCredentials();
    }

    // First try direct key lookup
    const direct = this.credentialsCache?.get(shop);
    if (direct) {
      return direct;
    }

    // If not found, search by the shop property value (in case key is an alias)
    if (this.credentialsCache) {
      for (const [, credentials] of this.credentialsCache.entries()) {
        if (credentials.shop === shop) {
          return credentials;
        }
      }
    }

    return null;
  }

  async setCredentials(shop: string, credentials: ShopCredentials): Promise<void> {
    if (!this.credentialsCache) {
      await this.loadCredentials();
    }

    this.credentialsCache?.set(shop, credentials);
    // In production, would write back to file here
  }

  private async loadCredentials(): Promise<void> {
    try {
      const data = await readFile(this.credentialsPath, "utf-8");
      const parsed = JSON.parse(data) as Record<string, ShopCredentials>;
      this.credentialsCache = new Map(Object.entries(parsed));
    } catch (error) {
      // File doesn't exist or is invalid, start with empty cache
      this.credentialsCache = new Map();
    }
  }
}

/**
 * Environment variable credential store
 * Reads from SOURCE_SHOP_TOKEN and DEST_SHOP_TOKEN
 */
export class EnvCredentialStore implements CredentialStore {
  async getCredentials(shop: string): Promise<ShopCredentials | null> {
    // Try to match by shop domain
    const shopKey = shop.replace(".myshopify.com", "").toUpperCase().replace(/-/g, "_");
    const token = process.env[`${shopKey}_TOKEN`];

    if (!token) {
      return null;
    }

    const result: ShopCredentials = {
      shop,
      accessToken: token,
    };

    const apiVersion = process.env["SHOPIFY_API_VERSION"];
    if (apiVersion) {
      return { ...result, apiVersion };
    }

    return result;
  }

  async setCredentials(): Promise<void> {
    throw new Error("Cannot set credentials in environment variable store");
  }
}

/**
 * Multi-shop authentication manager
 */
export class ShopifyAuth {
  private readonly credentialStore: CredentialStore;
  private readonly shopifyApi: ReturnType<typeof shopifyApi>;
  private readonly sessions: Map<string, Session>;
  private readonly debug: boolean;

  constructor(
    credentialStore?: CredentialStore,
    config?: {
      apiKey?: string;
      apiSecretKey?: string;
      hostName?: string;
      apiVersion?: ApiVersion;
      debug?: boolean;
    }
  ) {
    this.credentialStore = credentialStore ?? new EnvCredentialStore();
    this.sessions = new Map();
    this.debug = config?.debug ?? false;

    // Initialize shopifyApi without isCustomStoreApp since we manage tokens per-shop
    // We'll create sessions manually with customAppSession()
    // Using 2026-01 API version for bulkOperations query support and concurrent mutations
    this.shopifyApi = shopifyApi({
      apiKey: config?.apiKey ?? process.env["SHOPIFY_API_KEY"] ?? "not-needed-for-cli",
      apiSecretKey:
        config?.apiSecretKey ?? process.env["SHOPIFY_API_SECRET"] ?? "not-needed-for-cli",
      scopes: ["read_products", "write_products", "read_customers", "write_customers"],
      hostName: config?.hostName ?? process.env["SHOPIFY_HOST_NAME"] ?? "localhost:3000",
      apiVersion: config?.apiVersion ?? ApiVersion.January26,
      isEmbeddedApp: false,
      // Suppress INFO logs unless debug mode is enabled
      logger: {
        level: this.debug ? LogSeverity.Info : LogSeverity.Error,
      },
      // Note: We do NOT set isCustomStoreApp or adminApiAccessToken here
      // because we manage per-shop tokens dynamically via customAppSession()
    });
  }

  /**
   * Get or create a session for a shop
   */
  async getSession(shop: string): Promise<Session> {
    // Check if we already have a session
    const existing = this.sessions.get(shop);
    if (existing) {
      return existing;
    }

    // Retrieve credentials from store
    const credentials = await this.credentialStore.getCredentials(shop);
    if (!credentials) {
      throw new Error(
        `No credentials found for shop: ${shop}. Please configure credentials in ~/.product-update/credentials.json or environment variables.`
      );
    }

    // Create new session
    const session = this.shopifyApi.session.customAppSession(shop);
    session.accessToken = credentials.accessToken;

    // Store for reuse
    this.sessions.set(shop, session);

    return session;
  }

  /**
   * Create a GraphQL client for a shop
   */
  async getGraphQLClient(shop: string, forceCanary: boolean = false): Promise<{
    query: <T>(query: string, variables?: Record<string, unknown>) => Promise<T>;
    mutate: <T>(mutation: string, variables?: Record<string, unknown>, extraHeaders?: Record<string, string>) => Promise<T>;
  }> {
    const session = await this.getSession(shop);
    const client = new this.shopifyApi.clients.Graphql({ session });

    // Default headers - only add canary header if explicitly requested
    const defaultHeaders: Record<string, string> = {};
    if (forceCanary) {
      defaultHeaders["Shopify-Force-Canary"] = "unstable";
    }

    const debug = this.debug;

    return {
      query: async <T>(query: string, variables?: Record<string, unknown>): Promise<T> => {
        const options = variables
          ? { variables, headers: defaultHeaders }
          : { headers: defaultHeaders };

        if (debug) {
          console.log('\n🔍 Debug: GraphQL Query Request');
          console.log('  Headers:', JSON.stringify(defaultHeaders, null, 2));
          console.log('  Query:', query);
          console.log('  Variables:', variables ? JSON.stringify(variables, null, 2) : 'none\n');
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const response = await client.request(query, options as any);

        if (debug) {
          console.log('🔍 Debug: GraphQL Query Response');
          console.log('  Response Headers:', JSON.stringify(response.headers, null, 2));
          console.log('  Data:', JSON.stringify(response.data, null, 2));

          // Log canary routing status in debug mode
          const stage = response.headers?.['X-Shopify-Stage']?.[0] || response.headers?.['x-shopify-stage']?.[0];
          if (stage) {
            console.log(`  🎯 Routing: X-Shopify-Stage = ${stage}`);
          }
          console.log();
        }

        return response.data as T;
      },
      mutate: async <T>(mutation: string, variables?: Record<string, unknown>, extraHeaders?: Record<string, string>): Promise<T> => {
        // Merge default headers with any extra headers provided
        const headers = { ...defaultHeaders, ...extraHeaders };
        const options = variables
          ? { variables, headers }
          : { headers };

        if (debug) {
          // Log headers in debug mode when extra headers are provided or canary is enabled
          if ((extraHeaders && Object.keys(extraHeaders).length > 0) || forceCanary) {
            console.log('\n✓ GraphQL mutation headers:');
            Object.entries(headers).forEach(([key, value]) => {
              console.log(`  ${key}: ${value}`);
            });
            console.log();
          }
        }

        if (debug) {
          console.log('\n🔍 Debug: GraphQL Mutation Request');
          console.log('  Headers:', JSON.stringify(headers, null, 2));
          console.log('  Mutation:', mutation.substring(0, 200) + '...');
          console.log('  Variables:', variables ? JSON.stringify(variables).substring(0, 200) + '...' : 'none\n');
        }

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const response = await client.request(mutation, options as any);

        if (debug) {
          console.log('🔍 Debug: GraphQL Mutation Response');
          console.log('  Response Headers:', JSON.stringify(response.headers, null, 2));
          console.log('  Data:', JSON.stringify(response.data, null, 2));

          // Log canary routing status in debug mode
          const stage = response.headers?.['X-Shopify-Stage']?.[0] || response.headers?.['x-shopify-stage']?.[0];
          if (stage) {
            console.log(`  🎯 Routing: X-Shopify-Stage = ${stage}`);
          }
          console.log();
        }

        return response.data as T;
      },
    };
  }

  /**
   * Validate that credentials work for a shop
   */
  async validateCredentials(shop: string): Promise<{
    valid: boolean;
    scopes: readonly string[];
    error?: string;
  }> {
    try {
      const client = await this.getGraphQLClient(shop);

      const query = `
        query {
          shop {
            id
            name
            myshopifyDomain
          }
        }
      `;

      await client.query<{
        shop: { id: string; name: string; myshopifyDomain: string };
      }>(query);

      // Extract scopes from session
      const session = await this.getSession(shop);
      const scopes = session.scope?.toString().split(",") ?? [];

      return {
        valid: true,
        scopes,
      };
    } catch (error) {
      return {
        valid: false,
        scopes: [],
        error: error instanceof Error ? error.message : "Unknown error",
      };
    }
  }

  /**
   * Get the Shopify API instance for advanced usage
   */
  getApi(): ReturnType<typeof shopifyApi> {
    return this.shopifyApi;
  }
}
