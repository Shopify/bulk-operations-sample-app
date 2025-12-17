/**
 * Product Dataset Generator
 *
 * Generates synthetic product data with proper nested structure for testing
 * bulk operations. Products include productOptions to support future variant creation.
 */

import { randomBytes } from "node:crypto";
import { createWriteStream } from "node:fs";
import { Writable } from "node:stream";

const SALE_TAGS = ["flash-sale", "bfcm-2025", "winter-sale", "clearance", "limited-time"] as const;
const PRODUCT_TYPES = ["Snowboard", "Skis", "Boots", "Jackets", "Goggles", "Helmets", "Gloves", "Pants"] as const;
const VENDORS = ["JadedPixel", "MountainGear", "PowderCo", "AlpineSupply", "SnowPro"] as const;

const METAFIELD_NAMESPACES = [
  "custom",
  "sale_info",
  "inventory_details",
  "shipping_info",
  "marketing",
  "analytics"
] as const;

const METAFIELD_KEYS = [
  "sale_start_date",
  "sale_end_date",
  "discount_percentage",
  "featured_product",
  "supplier_sku",
  "warehouse_location",
  "estimated_delivery",
  "promotion_tier",
  "customer_rating",
  "stock_alert_threshold"
] as const;

// Variant options arrays
const SIZES = ["XXS", "XS", "S", "M", "L", "XL", "XXL", "XXXL"] as const;
const COLORS = ["Black", "White", "Red", "Blue", "Green", "Yellow", "Orange", "Purple", "Pink", "Brown", "Gray", "Navy"] as const;
const MATERIALS = ["Cotton", "Polyester", "Wool", "Silk", "Linen", "Denim", "Leather", "Suede"] as const;

interface ProductMetafield {
  namespace: string;
  key: string;
  value: string;
  type: string;
}

interface ProductOptionValue {
  name: string;
}

interface ProductOption {
  name: string;
  values: ProductOptionValue[];
}

interface VariantInput {
  optionValues: Array<{
    optionName: string;
    name: string;
  }>;
  price: string;
}

interface ProductInput {
  input: {
    title: string;
    descriptionHtml: string;
    productType: string;
    vendor: string;
    tags: readonly string[];
    metafields: ProductMetafield[];
    productOptions?: ProductOption[];  // Optional - omit when variants are provided
    variants?: VariantInput[];
  };
}

/**
 * Generate a random product title
 */
function generateProductTitle(): string {
  const adjectives = ["Premium", "Elite", "Pro", "Ultimate", "Advanced", "Performance", "Classic"];
  const colors = ["Black", "Blue", "Red", "White", "Green", "Yellow", "Silver"];
  const type = PRODUCT_TYPES[Math.floor(Math.random() * PRODUCT_TYPES.length)] ?? "Snowboard";
  const adjective = adjectives[Math.floor(Math.random() * adjectives.length)] ?? "Premium";
  const color = colors[Math.floor(Math.random() * colors.length)] ?? "Black";
  const code = randomBytes(2).toString("hex").toUpperCase();

  return `${adjective} ${type} - ${color} (${code})`;
}

/**
 * Generate sale description HTML
 */
function generateSaleDescription(): string {
  const saleEndDate = new Date(Date.now() + (7 + Math.floor(Math.random() * 23)) * 86400000);

  return `<h2>Flash Sale - Limited Time Offer!</h2>
<p>Save big on this premium winter gear. Perfect for the upcoming season.</p>
<ul>
  <li>High-quality construction</li>
  <li>Professional-grade performance</li>
  <li>Limited stock available</li>
  <li>Sale ends ${saleEndDate.toISOString().split('T')[0]}</li>
</ul>
<p>Don't miss out on this incredible deal. Order now while supplies last!</p>
<p><strong>Free shipping on orders over $100</strong></p>`;
}

/**
 * Generate sale tags
 */
function generateSaleTags(benchmarkTag?: string): readonly string[] {
  const baseTags = Array.from({ length: 2 + Math.floor(Math.random() * 3) }, () => {
    const tag = SALE_TAGS[Math.floor(Math.random() * SALE_TAGS.length)];
    return tag ?? "flash-sale";
  });
  const seasonTags = ["winter-2025", "season-sale", "new-arrival"];
  const categoryTags = ["outdoor", "winter-sports", "equipment"];

  const selectedSeasonTags = seasonTags.slice(0, 2);
  const selectedCategoryTag = categoryTags[Math.floor(Math.random() * categoryTags.length)] ?? "outdoor";

  const allTags = [...baseTags, ...selectedSeasonTags, selectedCategoryTag];

  // Add benchmark tag if provided (for isolating test data)
  if (benchmarkTag) {
    allTags.push(benchmarkTag);
  }

  return Array.from(new Set(allTags));
}

/**
 * Generate metafield value
 */
function generateMetafieldValue(): string {
  const type = Math.floor(Math.random() * 5);

  switch (type) {
    case 0:
      return new Date().toISOString().split('T')[0] ?? new Date().toISOString();
    case 1:
      return `${10 + Math.floor(Math.random() * 41)}%`;
    case 2:
      return randomBytes(16).toString("hex");
    case 3:
      return (1 + Math.floor(Math.random() * 100)).toString();
    default:
      return `SALE_${randomBytes(4).toString("hex").toUpperCase()}`;
  }
}

/**
 * Generate product metafields
 */
function generateMetafields(count: number): ProductMetafield[] {
  return Array.from({ length: count }, (_, i) => {
    const namespace = METAFIELD_NAMESPACES[Math.floor(Math.random() * METAFIELD_NAMESPACES.length)] ?? "custom";
    const key = METAFIELD_KEYS[Math.floor(Math.random() * METAFIELD_KEYS.length)] ?? "custom_field";

    return {
      namespace,
      key: `${key}_${i + 1}`,
      value: generateMetafieldValue(),
      type: "single_line_text_field"
    };
  });
}

/**
 * Product option values
 */
const PRODUCT_COLORS = ["Red", "Blue", "Green"] as const;
const PRODUCT_SIZES = ["Small", "Medium", "Large"] as const;

/**
 * Generate product options (Color, Size)
 * Simplified to 3x3 = 9 variants per product for reasonable performance
 */
function generateProductOptions(): ProductOption[] {
  return [
    {
      name: "Color",
      values: PRODUCT_COLORS.map(name => ({ name }))
    },
    {
      name: "Size",
      values: PRODUCT_SIZES.map(name => ({ name }))
    }
  ];
}

/**
 * Generate all variant combinations for a product
 * Creates 9 variants (3 colors × 3 sizes)
 */
function generateVariants(): VariantInput[] {
  const variants: VariantInput[] = [];
  const basePrice = 19.99 + Math.random() * 80; // Random price between $19.99 and $99.99

  for (const color of PRODUCT_COLORS) {
    for (const size of PRODUCT_SIZES) {
      // Add small price variation per variant
      const priceVariation = Math.random() * 5;
      const variantPrice = (basePrice + priceVariation).toFixed(2);

      variants.push({
        optionValues: [
          { optionName: "Color", name: color },
          { optionName: "Size", name: size }
        ],
        price: variantPrice
      });
    }
  }

  return variants;
}

/**
 * Generate a single product mutation input
 */
function generateProductInput(benchmarkTag?: string): ProductInput {
  return {
    input: {
      title: generateProductTitle(),
      descriptionHtml: generateSaleDescription(),
      productType: PRODUCT_TYPES[Math.floor(Math.random() * PRODUCT_TYPES.length)] ?? "Snowboard",
      vendor: VENDORS[Math.floor(Math.random() * VENDORS.length)] ?? "JadedPixel",
      tags: generateSaleTags(benchmarkTag),
      metafields: generateMetafields(5),
      productOptions: generateProductOptions()
      // Note: Shopify creates 1 default variant automatically from productOptions
      // To add more variants, need separate productVariantsBulkCreate mutation
    }
  };
}

/**
 * Generate products dataset as JSONL stream
 * Supports generation by size (bytes) or count (number of products)
 */
export async function* generateProducts(
  options: { targetSizeBytes?: number; targetCount?: number; benchmarkTag?: string }
): AsyncIterable<string> {
  let currentSize = 0;
  let productsGenerated = 0;

  // Generate based on count if specified, otherwise by size
  const shouldContinue = options.targetCount
    ? () => productsGenerated < options.targetCount!
    : () => currentSize < options.targetSizeBytes!;

  while (shouldContinue()) {
    const product = generateProductInput(options.benchmarkTag);
    const jsonLine = JSON.stringify(product) + "\n";

    currentSize += Buffer.byteLength(jsonLine, "utf8");
    productsGenerated++;

    yield jsonLine;
  }
}

export interface GeneratorOptions {
  outputFile: string;
  targetSizeMB?: number;
  targetCount?: number;
  benchmarkTag?: string;
  onProgress?: (stats: GeneratorStats) => void;
}

export interface GeneratorStats {
  productsGenerated: number;
  currentSizeMB: number;
  targetSizeMB?: number;
  targetCount?: number;
  percentComplete: number;
}

/**
 * Generate dataset to file with progress tracking
 */
export async function generateProductsToFile(options: GeneratorOptions): Promise<GeneratorStats> {
  const { outputFile, targetSizeMB, targetCount, benchmarkTag, onProgress } = options;

  // Validate that either targetSizeMB or targetCount is provided
  if (!targetSizeMB && !targetCount) {
    throw new Error("Either targetSizeMB or targetCount must be provided");
  }

  const targetSizeBytes = targetSizeMB ? targetSizeMB * 1024 * 1024 : undefined;

  const writeStream = createWriteStream(outputFile, { encoding: "utf8" });

  let currentSizeBytes = 0;
  let productsGenerated = 0;

  try {
    for await (const line of generateProducts({ targetSizeBytes, targetCount, benchmarkTag })) {
      writeStream.write(line);

      currentSizeBytes += Buffer.byteLength(line, "utf8");
      productsGenerated++;

      // Report progress every 100 products
      if (productsGenerated % 100 === 0 && onProgress) {
        // Calculate percent complete based on mode
        let percentComplete: number;
        if (targetCount) {
          percentComplete = (productsGenerated / targetCount) * 100;
        } else if (targetSizeBytes) {
          percentComplete = (currentSizeBytes / targetSizeBytes) * 100;
        } else {
          percentComplete = 0;
        }

        const stats: GeneratorStats = {
          productsGenerated,
          currentSizeMB: currentSizeBytes / 1024 / 1024,
          targetSizeMB,
          targetCount,
          percentComplete
        };
        onProgress(stats);
      }
    }

    // Close the stream
    await new Promise<void>((resolve, reject) => {
      writeStream.end(() => resolve());
      writeStream.on("error", reject);
    });

    return {
      productsGenerated,
      currentSizeMB: currentSizeBytes / 1024 / 1024,
      targetSizeMB,
      targetCount,
      percentComplete: 100
    };
  } catch (error) {
    writeStream.destroy();
    throw error;
  }
}
