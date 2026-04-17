/**
 * Generates rich, realistic product data for benchmarking.
 */

interface ProductOptionInput {
  name: string;
  values: Array<{ name: string }>;
}

interface MetafieldInput {
  namespace: string;
  key: string;
  type: string;
  value: string;
}

export interface ProductCreateInput {
  title: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  status: string;
  productOptions?: ProductOptionInput[];
  metafields: MetafieldInput[];
}

const CATEGORIES = [
  { type: "Running Shoes", vendor: "StrideForce Athletics", adjectives: ["Lightweight", "Trail-Ready", "Cushioned", "Responsive"] },
  { type: "Coffee", vendor: "Summit Roasters Co.", adjectives: ["Single-Origin", "Dark Roast", "Fair Trade", "Small Batch"] },
  { type: "Backpack", vendor: "Trailhead Gear", adjectives: ["Waterproof", "Ultra-Light", "Expedition", "Everyday"] },
  { type: "Candle", vendor: "Ember & Glow Studio", adjectives: ["Hand-Poured", "Soy Wax", "Artisan", "Long-Burn"] },
  { type: "Notebook", vendor: "Inkwell Paper Co.", adjectives: ["Dot-Grid", "Leather-Bound", "Recycled", "Premium"] },
  { type: "Skincare", vendor: "Dewdrop Naturals", adjectives: ["Hydrating", "Vitamin C", "Gentle", "Organic"] },
  { type: "Watch", vendor: "Meridian Timepieces", adjectives: ["Automatic", "Minimalist", "Solar-Powered", "Vintage"] },
  { type: "Plant", vendor: "Verdant Home Co.", adjectives: ["Indoor", "Low-Maintenance", "Tropical", "Air-Purifying"] },
];

const COLORS = ["Obsidian", "Arctic White", "Canyon Red", "Pacific Blue", "Forest Sage", "Honey Gold", "Storm Gray", "Midnight Plum"];
const MATERIALS = ["Organic Cotton", "Recycled Polyester", "Bamboo Blend", "Merino Wool", "Canvas", "Vegan Leather"];
const COUNTRIES = ["United States", "Japan", "Portugal", "Canada", "New Zealand", "Sweden"];

const SIZE_OPTIONS: ProductOptionInput = {
  name: "Size",
  values: [{ name: "Small" }, { name: "Medium" }, { name: "Large" }],
};

const COLOR_OPTIONS: ProductOptionInput = {
  name: "Color",
  values: [{ name: "Obsidian" }, { name: "Arctic White" }, { name: "Pacific Blue" }],
};

function randomFrom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

function generateProduct(index: number): ProductCreateInput {
  const category = CATEGORIES[index % CATEGORIES.length]!;
  const adjective = category.adjectives[index % category.adjectives.length]!;
  const color = COLORS[index % COLORS.length]!;
  const hex = Math.random().toString(16).substring(2, 6);

  const title = `${adjective} ${category.type} — ${color} #${hex}`;

  const description = `
    <h2>${adjective} ${category.type}</h2>
    <p>Crafted by <strong>${category.vendor}</strong>, this ${category.type.toLowerCase()} combines
    quality materials with thoughtful design. Perfect for those who value both style and substance.</p>
    <ul>
      <li>Material: ${randomFrom(MATERIALS)}</li>
      <li>Origin: ${randomFrom(COUNTRIES)}</li>
      <li>SKU: BM-${(index + 1).toString().padStart(5, "0")}</li>
    </ul>
    <p><em>Part of the Spring 2026 Editions benchmark collection.</em></p>
  `.trim();

  const metafields: MetafieldInput[] = [
    {
      namespace: "custom",
      key: "material",
      type: "single_line_text_field",
      value: randomFrom(MATERIALS),
    },
    {
      namespace: "custom",
      key: "origin_country",
      type: "single_line_text_field",
      value: randomFrom(COUNTRIES),
    },
    {
      namespace: "custom",
      key: "weight_grams",
      type: "number_integer",
      value: String(100 + Math.floor(Math.random() * 900)),
    },
  ];

  return {
    title,
    descriptionHtml: description,
    vendor: category.vendor,
    productType: category.type,
    tags: ["benchmark-test", category.type.toLowerCase().replace(/\s+/g, "-"), `batch-${Math.floor(index / 25)}`],
    status: "DRAFT",
    metafields,
  };
}

function addVariantOptions(product: ProductCreateInput, variantsPerProduct: number): ProductCreateInput {
  if (variantsPerProduct <= 1) return product;

  const options: ProductOptionInput[] = [];

  if (variantsPerProduct <= 3) {
    options.push({
      name: "Size",
      values: [{ name: "Small" }, { name: "Medium" }, { name: "Large" }].slice(0, variantsPerProduct),
    });
  } else {
    options.push(SIZE_OPTIONS);
    const colorCount = Math.min(variantsPerProduct, 5) - 3 + 1;
    options.push({
      name: "Color",
      values: COLOR_OPTIONS.values.slice(0, Math.max(1, colorCount)),
    });
  }

  return { ...product, productOptions: options };
}

export interface GeneratedBenchmarkData {
  products: ProductCreateInput[];
  /** Single JSONL string for backwards compat */
  jsonl: string;
  /** JSONL split into up to 5 chunks for concurrent bulk operations */
  jsonlChunks: string[];
}

const MAX_BULK_OPS = 5;

/**
 * Generate benchmark data: an array of products for sync, and JSONL chunks for bulk.
 */
export function generateBenchmarkData(count: number, variantsPerProduct: number): GeneratedBenchmarkData {
  const products: ProductCreateInput[] = [];

  for (let i = 0; i < count; i++) {
    const base = generateProduct(i);
    products.push(addVariantOptions(base, variantsPerProduct));
  }

  const jsonlLines = products.map((p) => JSON.stringify({ input: p }));
  const jsonl = jsonlLines.join("\n");

  // Split into up to 5 chunks (at least 1 product per chunk)
  const numChunks = Math.min(MAX_BULK_OPS, count);
  const chunkSize = Math.ceil(count / numChunks);
  const jsonlChunks: string[] = [];
  for (let i = 0; i < numChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(start + chunkSize, count);
    if (start < end) {
      jsonlChunks.push(jsonlLines.slice(start, end).join("\n"));
    }
  }

  return { products, jsonl, jsonlChunks };
}
