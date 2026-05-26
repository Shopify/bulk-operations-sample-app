/**
 * Generates rich, realistic product data for benchmarking.
 *
 * Everything is packed into a single `productCreate` mutation — no follow-up
 * calls. We can set the product-level fields (title, description, SEO, tags,
 * metafields, options) and Shopify will generate the variants from the
 * Cartesian product of the option values we provide.
 *
 * Per-variant data (price, SKU, barcode, weight) is NOT set here — the
 * `variants` field on `ProductCreateInput` was removed from the public API
 * in 2024-07, so setting it would require a separate `productVariantsBulkCreate`
 * mutation. That's intentionally out of scope for this benchmark.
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

interface SeoInput {
  title: string;
  description: string;
}

/**
 * Tag stamped on every product the sample app creates. The Danger-zone
 * "Delete all" flow uses this tag to scope its bulk delete so the tool
 * never touches products the merchant created themselves. Per-run tags
 * (e.g. `bulk-ops-test-abc12345`) are layered on top for per-run cleanup.
 */
export const SHARED_PRODUCT_TAG = "bulk-ops-test";

export interface ProductCreateInput {
  title: string;
  /** Optional explicit handle. When omitted, Shopify auto-derives from title. */
  handle?: string;
  descriptionHtml: string;
  vendor: string;
  productType: string;
  tags: string[];
  status: string;
  giftCard: boolean;
  seo: SeoInput;
  productOptions?: ProductOptionInput[];
  metafields: MetafieldInput[];
}

/* ------------------------------------------------------------------ */
/*  Supported variant-per-product counts                              */
/* ------------------------------------------------------------------ */

/**
 * Allowed values for `variantsPerProduct`. Each maps to an exact factorization
 * into ≤ 3 option axes. Shopify's hard cap is 3 options and 2048 variants per
 * product, so 100 stays well inside the limit.
 */
export const VARIANTS_PER_PRODUCT_CHOICES = [1, 2, 3, 5, 20, 50, 100] as const;
export type VariantsPerProduct = (typeof VARIANTS_PER_PRODUCT_CHOICES)[number];

export const MAX_VARIANTS_PER_PRODUCT = 100;

/** Factorization of a variant count into ≤ 3 option-value counts. */
const VARIANT_FACTORIZATIONS: Record<number, number[]> = {
  1: [],
  2: [2],
  3: [3],
  5: [5],
  20: [5, 4],
  50: [5, 5, 2],
  100: [5, 5, 4],
};

function factorizeVariants(variantsPerProduct: number): number[] {
  return VARIANT_FACTORIZATIONS[variantsPerProduct] ?? [];
}

/* ------------------------------------------------------------------ */
/*  Category catalogue                                                */
/* ------------------------------------------------------------------ */

/** Option axis templates — always 5 realistic values per axis so we can slice. */
interface Category {
  type: string;
  vendor: string;
  adjectives: readonly string[];
  /** 2-3 option axes, each with ≥ 5 realistic values. */
  options: ReadonlyArray<{ name: string; values: readonly string[] }>;
  tagline: readonly string[];
  features: readonly string[];
  care: string;
  materials: readonly string[];
  seasons: readonly string[];
  useCases: readonly string[];
}

const CATEGORIES: readonly Category[] = [
  {
    type: "Running Shoes",
    vendor: "StrideForce Athletics",
    adjectives: ["Lightweight", "Trail-Ready", "Cushioned", "Responsive", "All-Terrain"],
    options: [
      { name: "Size", values: ["US 7", "US 8", "US 9", "US 10", "US 11"] },
      { name: "Color", values: ["Obsidian", "Arctic White", "Canyon Red", "Pacific Blue", "Forest Sage"] },
      { name: "Width", values: ["Narrow", "Standard", "Wide", "Extra Wide"] },
    ],
    tagline: [
      "Engineered for the long run.",
      "Built for pavement, trails, and every step in between.",
      "Your next personal best starts here.",
    ],
    features: [
      "Responsive foam midsole with 28mm of heel stack",
      "Breathable engineered-mesh upper with targeted overlays",
      "Rubber outsole with multi-directional lugs for grip on mixed surfaces",
      "Recycled-content laces and tongue padding",
      "Reflective accents for low-light visibility",
    ],
    care: "Hand-wash with cool water and mild soap. Remove insoles and air-dry away from direct heat.",
    materials: ["Engineered mesh", "Recycled polyester", "EVA foam", "Rubber compound"],
    seasons: ["ss26", "spring-2026"],
    useCases: ["road-running", "trail", "training", "everyday"],
  },
  {
    type: "Coffee",
    vendor: "Summit Roasters Co.",
    adjectives: ["Single-Origin", "Small-Batch", "Fair-Trade", "Cold-Brew Ready", "Direct-Trade"],
    options: [
      { name: "Roast", values: ["Light", "Medium-Light", "Medium", "Medium-Dark", "Dark"] },
      { name: "Grind", values: ["Whole Bean", "Coarse", "Medium", "Fine", "Espresso"] },
      { name: "Bag Size", values: ["8 oz", "12 oz", "16 oz", "2 lb"] },
    ],
    tagline: [
      "Roasted to order in small batches.",
      "From farm to cup — traceable every step.",
      "A cup worth slowing down for.",
    ],
    features: [
      "Tasting notes: dark chocolate, candied orange, and toasted almond",
      "Altitude: 1,650–1,850 masl",
      "Process: fully washed, sun-dried on raised beds",
      "Shipped within 7 days of roasting",
      "Direct-trade with producer co-op — full traceability",
    ],
    care: "Store in an airtight container at room temperature. Use within 30 days of opening for peak flavour.",
    materials: ["100% arabica beans"],
    seasons: ["year-round", "limited-release"],
    useCases: ["espresso", "pour-over", "french-press", "cold-brew"],
  },
  {
    type: "Backpack",
    vendor: "Trailhead Gear",
    adjectives: ["Waterproof", "Ultra-Light", "Expedition-Ready", "Everyday", "Technical"],
    options: [
      { name: "Capacity", values: ["18L", "24L", "32L", "45L", "60L"] },
      { name: "Color", values: ["Obsidian", "Olive Drab", "Canyon Red", "Storm Gray", "Forest Sage"] },
      { name: "Frame", values: ["Frameless", "Internal Frame", "Hybrid", "External Frame"] },
    ],
    tagline: [
      "Carry everything. Notice nothing.",
      "Built to outlast the trail.",
      "The last bag you'll ever need.",
    ],
    features: [
      "Roll-top main compartment with welded-seam waterproofing",
      "Load-bearing hip belt with ventilated mesh back panel",
      "Dual compression straps and external gear loops",
      "Hydration-reservoir sleeve, rain-cover tucked into base",
      "Lifetime repair guarantee backed by the manufacturer",
    ],
    care: "Spot-clean with cool water and mild soap. Do not machine-wash. Store in a dry, ventilated space.",
    materials: ["210D recycled ripstop nylon", "Bluesign-certified DWR coating", "YKK zippers"],
    seasons: ["ss26", "aw26"],
    useCases: ["commuting", "weekend-trip", "thru-hiking", "travel"],
  },
  {
    type: "Candle",
    vendor: "Ember & Glow Studio",
    adjectives: ["Hand-Poured", "Soy-Wax", "Artisan", "Long-Burn", "Small-Batch"],
    options: [
      { name: "Scent", values: ["Cedar & Vetiver", "Fig & Black Pepper", "Smoked Oud", "Linen & Lavender", "Blood Orange"] },
      { name: "Size", values: ["4 oz", "8 oz", "12 oz", "16 oz", "22 oz"] },
      { name: "Vessel", values: ["Matte Black", "Frosted Glass", "Ceramic", "Recycled Amber"] },
    ],
    tagline: [
      "Hand-poured in small batches.",
      "Light it, and the room changes.",
      "Made for long, quiet evenings.",
    ],
    features: [
      "100% US-grown soy wax blended with coconut and apricot",
      "Cotton-and-paper wick — trimmed for an even, soot-free burn",
      "Phthalate-free fragrance oil, blended in-house",
      "Burn time: 55 hours in the 8 oz size",
      "Reusable vessel — wash with warm water once the wick is retired",
    ],
    care: "Trim the wick to ¼\" before each lighting. Never burn for more than 4 hours at a time.",
    materials: ["Soy wax", "Coconut wax", "Cotton-paper wick"],
    seasons: ["autumn", "winter", "year-round"],
    useCases: ["home-fragrance", "gift", "self-care"],
  },
  {
    type: "Notebook",
    vendor: "Inkwell Paper Co.",
    adjectives: ["Dot-Grid", "Leather-Bound", "Recycled-Paper", "Premium", "Pocket"],
    options: [
      { name: "Size", values: ["Pocket (A6)", "Memo (B6)", "Standard (A5)", "Composition (B5)", "Large (A4)"] },
      { name: "Layout", values: ["Blank", "Lined", "Dot-Grid", "Graph", "Planner"] },
      { name: "Cover", values: ["Cognac Leather", "Vegan Leather", "Linen", "Kraft"] },
    ],
    tagline: [
      "Paper that's a pleasure to write on.",
      "A notebook worth keeping.",
      "Ideas deserve better paper.",
    ],
    features: [
      "120 gsm Tomoe River-style paper — fountain-pen friendly, minimal ghosting",
      "192 numbered pages with an index and two ribbon bookmarks",
      "Lay-flat binding reinforced with an elastic closure",
      "FSC-certified cover stock and acid-free interior paper",
      "Expandable back pocket for loose notes and ephemera",
    ],
    care: "Keep dry. Condition the leather cover every 6 months with a neutral leather balm.",
    materials: ["120gsm FSC-certified paper", "Full-grain leather", "Cotton ribbon"],
    seasons: ["year-round"],
    useCases: ["journaling", "bullet-journal", "sketching", "notes"],
  },
  {
    type: "Skincare",
    vendor: "Dewdrop Naturals",
    adjectives: ["Hydrating", "Vitamin-C", "Gentle", "Organic", "Barrier-Repair"],
    options: [
      { name: "Volume", values: ["15 ml", "30 ml", "50 ml", "100 ml", "200 ml"] },
      { name: "Concentration", values: ["Starter 0.5%", "Daily 1%", "Standard 2%", "Advanced 5%", "Max 10%"] },
      { name: "Scent", values: ["Unscented", "Rose", "Citrus", "Sandalwood"] },
    ],
    tagline: [
      "Clinical results, clean ingredients.",
      "Dermatologist-tested, thoughtfully formulated.",
      "Works hard, feels light.",
    ],
    features: [
      "Clinically-tested formula with peer-reviewed actives",
      "pH-balanced to 5.5 — safe for daily use",
      "Free of parabens, sulfates, phthalates, and synthetic fragrance",
      "Cruelty-free and Leaping Bunny certified",
      "Airless pump packaging preserves potency",
    ],
    care: "Store in a cool, dry place. Use within 6 months of opening. Patch-test before first use.",
    materials: ["Hyaluronic acid", "Niacinamide", "Vitamin C (THD ascorbate)", "Ceramides NP"],
    seasons: ["year-round"],
    useCases: ["daily-routine", "pm-routine", "sensitive-skin", "travel"],
  },
  {
    type: "Watch",
    vendor: "Meridian Timepieces",
    adjectives: ["Automatic", "Minimalist", "Solar-Powered", "Vintage-Inspired", "Field"],
    options: [
      { name: "Band", values: ["Brown Leather", "Black Leather", "Stainless Mesh", "Oyster Bracelet", "Nylon NATO"] },
      { name: "Dial", values: ["Cream", "Matte Black", "Slate Grey", "Midnight Blue", "Champagne"] },
      { name: "Case Size", values: ["36 mm", "38 mm", "40 mm", "42 mm"] },
    ],
    tagline: [
      "A watch for the next decade.",
      "Time, told quietly.",
      "Crafted to age well.",
    ],
    features: [
      "Swiss-Japanese hybrid automatic movement, 42-hour power reserve",
      "316L stainless steel case with sapphire-crystal glass",
      "100m water resistance — swim-safe, not dive-grade",
      "Screw-down caseback with individually-numbered serial",
      "2-year international warranty with full-service network",
    ],
    care: "Service every 4-5 years. Rinse with fresh water after exposure to saltwater.",
    materials: ["316L stainless steel", "Sapphire crystal", "Full-grain leather strap"],
    seasons: ["year-round"],
    useCases: ["dress", "everyday", "travel", "field"],
  },
  {
    type: "Plant",
    vendor: "Verdant Home Co.",
    adjectives: ["Indoor", "Low-Maintenance", "Tropical", "Air-Purifying", "Statement"],
    options: [
      { name: "Pot Size", values: ["4\"", "6\"", "8\"", "10\"", "12\""] },
      { name: "Pot Color", values: ["Natural Terracotta", "Matte White", "Charcoal", "Sage", "Eggshell"] },
      { name: "Care Level", values: ["Beginner", "Intermediate", "Advanced", "Expert"] },
    ],
    tagline: [
      "Delivered happy, potted, and ready.",
      "A living thing for your living room.",
      "Plants, not decor.",
    ],
    features: [
      "Nursery-grown in greenhouses, hardened off before shipping",
      "Shipped in a bio-based pot with well-draining potting mix",
      "Includes a printed care card with light and watering cues",
      "30-day plant-health guarantee — we'll replace it if it doesn't settle in",
      "Carbon-neutral shipping with insulated cold-weather packaging",
    ],
    care: "Bright, indirect light. Water when the top inch of soil is dry. Rotate weekly for even growth.",
    materials: ["Organic potting mix", "Terracotta or recycled pot"],
    seasons: ["year-round"],
    useCases: ["home-decor", "desk", "low-light", "statement"],
  },
] as const;

const COUNTRIES = ["United States", "Japan", "Portugal", "Canada", "New Zealand", "Sweden", "Italy", "Germany"] as const;

/* ------------------------------------------------------------------ */
/*  Deterministic-ish helpers                                          */
/* ------------------------------------------------------------------ */

function pick<T>(arr: readonly T[], seed: number): T {
  return arr[seed % arr.length]!;
}

function randomFrom<T>(arr: readonly T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

function sampleN<T>(arr: readonly T[], n: number, seed: number): T[] {
  const out: T[] = [];
  const len = arr.length;
  for (let i = 0; i < Math.min(n, len); i++) {
    out.push(arr[(seed + i * 3 + 1) % len]!);
  }
  return out;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/* ------------------------------------------------------------------ */
/*  Option / metafield builders                                        */
/* ------------------------------------------------------------------ */

function buildOptions(category: Category, variantsPerProduct: number): ProductOptionInput[] | undefined {
  const factors = factorizeVariants(variantsPerProduct);
  if (factors.length === 0) return undefined;

  const options: ProductOptionInput[] = [];
  for (let i = 0; i < factors.length && i < category.options.length && i < 3; i++) {
    const axis = category.options[i]!;
    const count = factors[i]!;
    const values = axis.values.slice(0, count).map((name) => ({ name }));
    if (values.length === 0) continue;
    options.push({ name: axis.name, values });
  }
  return options.length > 0 ? options : undefined;
}

function buildDescriptionHtml(args: {
  category: Category;
  adjective: string;
  material: string;
  origin: string;
  sku: string;
  index: number;
}): string {
  const { category, adjective, material, origin, sku, index } = args;
  const tagline = pick(category.tagline, index);
  const features = sampleN(category.features, 4, index);

  return [
    `<h2>${adjective} ${category.type}</h2>`,
    `<p><strong>${tagline}</strong></p>`,
    `<p>Crafted by <em>${category.vendor}</em>, the ${adjective.toLowerCase()} ${category.type.toLowerCase()} `,
    `pairs considered design with materials you can trust. Made from ${material.toLowerCase()}, finished in `,
    `${origin}, and built to stay with you for the long haul.</p>`,
    `<h3>Details</h3>`,
    `<ul>`,
    ...features.map((f) => `  <li>${f}</li>`),
    `</ul>`,
    `<h3>Specifications</h3>`,
    `<table>`,
    `  <tr><th>Materials</th><td>${material}</td></tr>`,
    `  <tr><th>Made in</th><td>${origin}</td></tr>`,
    `  <tr><th>Model</th><td>${sku}</td></tr>`,
    `  <tr><th>Collection</th><td>Spring 2026 Editions</td></tr>`,
    `</table>`,
    `<h3>Care</h3>`,
    `<p>${category.care}</p>`,
    `<p><em>Part of the Spring 2026 Editions sample collection — a curated set designed to showcase the full `,
    `range of product data you can configure in a single <code>productCreate</code> mutation.</em></p>`,
  ].join("\n");
}

function buildMetafields(args: {
  category: Category;
  material: string;
  origin: string;
  index: number;
}): MetafieldInput[] {
  const { category, material, origin, index } = args;
  const warrantyMonths = [12, 24, 36, 60, 120][index % 5]!;
  const sustainabilityScore = 60 + ((index * 7) % 40); // 60-99
  const weightGrams = 100 + ((index * 37) % 900);
  const launchDate = new Date(2026, index % 12, 1 + (index % 25)).toISOString().slice(0, 10);
  const useCases = sampleN(category.useCases, 3, index);
  const seasons = sampleN(category.seasons, 2, index);
  const dimensions = {
    length_mm: 100 + ((index * 11) % 500),
    width_mm: 50 + ((index * 7) % 200),
    height_mm: 20 + ((index * 5) % 100),
  };
  const features = sampleN(category.features, 3, index);

  return [
    { namespace: "custom", key: "material", type: "single_line_text_field", value: material },
    { namespace: "custom", key: "origin_country", type: "single_line_text_field", value: origin },
    { namespace: "custom", key: "weight_grams", type: "number_integer", value: String(weightGrams) },
    { namespace: "custom", key: "warranty_months", type: "number_integer", value: String(warrantyMonths) },
    {
      namespace: "custom",
      key: "sustainability_score",
      type: "number_integer",
      value: String(sustainabilityScore),
    },
    { namespace: "custom", key: "launch_date", type: "date", value: launchDate },
    {
      namespace: "custom",
      key: "care_instructions",
      type: "multi_line_text_field",
      value: category.care,
    },
    {
      namespace: "custom",
      key: "dimensions",
      type: "json",
      value: JSON.stringify(dimensions),
    },
    {
      namespace: "custom",
      key: "use_cases",
      type: "list.single_line_text_field",
      value: JSON.stringify(useCases),
    },
    {
      namespace: "custom",
      key: "seasons",
      type: "list.single_line_text_field",
      value: JSON.stringify(seasons),
    },
    {
      namespace: "custom",
      key: "highlights",
      type: "list.single_line_text_field",
      value: JSON.stringify(features),
    },
  ];
}

/* ------------------------------------------------------------------ */
/*  Core generator                                                     */
/* ------------------------------------------------------------------ */

function generateProduct(
  index: number,
  variantsPerProduct: number,
  extraTag?: string,
  handlePrefix?: string,
): ProductCreateInput {
  const category = CATEGORIES[index % CATEGORIES.length]!;
  const adjective = pick(category.adjectives, index);
  const colorValue = pick(category.options[1]?.values ?? ["Obsidian"], index);
  const model = `${String.fromCharCode(65 + (index % 26))}${(index % 900) + 100}`;
  const sku = `BM-${(index + 1).toString().padStart(5, "0")}`;

  const title = `${adjective} ${category.type} — ${colorValue} (${model})`;
  const material = pick(category.materials, index);
  const origin = pick(COUNTRIES, index);

  const descriptionHtml = buildDescriptionHtml({
    category,
    adjective,
    material,
    origin,
    sku,
    index,
  });

  const tagline = pick(category.tagline, index);
  const seo: SeoInput = {
    title: `${adjective} ${category.type} — ${category.vendor}`.slice(0, 70),
    description: tagline.slice(0, 160),
  };

  // Handle strategy: when sync and bulk both run, they hit `productCreate`
  // concurrently with identical titles, producing identical auto-derived
  // handles. Shopify's auto-suffix (`-1`, `-2`, …) for handle collisions is
  // racy under that load — one path wins, the other gets a
  // `Handle has already been taken` userError and silently drops the product.
  //
  // To make the comparison reliable, callers pass a `handlePrefix` that
  // namespaces the handle per (run, path). Sync prefixes with `…-s`, bulk
  // with `…-b`, so the two paths never collide on the same key. Falls back
  // to Shopify's auto-handle when no prefix is supplied (single-path use).
  const handle = handlePrefix
    ? `${handlePrefix}-${index.toString().padStart(6, "0")}`
    : undefined;

  const useCaseTags = sampleN(category.useCases, 2, index);
  const seasonTags = sampleN(category.seasons, 1, index);
  const tags = [
    SHARED_PRODUCT_TAG,
    ...(extraTag ? [extraTag] : []),
    slug(category.type),
    slug(adjective),
    slug(colorValue),
    `vendor-${slug(category.vendor)}`,
    `batch-${Math.floor(index / 25)}`,
    ...useCaseTags.map(slug),
    ...seasonTags.map(slug),
  ];

  return {
    title,
    ...(handle && { handle }),
    descriptionHtml,
    vendor: category.vendor,
    productType: category.type,
    tags,
    status: "DRAFT",
    giftCard: false,
    seo,
    productOptions: buildOptions(category, variantsPerProduct),
    metafields: buildMetafields({ category, material, origin, index }),
  };
}

/* ------------------------------------------------------------------ */
/*  Concurrency / bulk planning                                        */
/* ------------------------------------------------------------------ */

export interface GeneratedBenchmarkData {
  products: ProductCreateInput[];
  /** Single JSONL string for backwards compat */
  jsonl: string;
  /** JSONL split into up to MAX_BULK_OPS chunks for concurrent bulk operations */
  jsonlChunks: string[];
}

/** Maximum concurrent bulk operations Shopify will run per app + shop. */
export const MAX_BULK_OPS = 5;

/**
 * Shopify's hard limit on staged-upload size for `bulkOperationRunMutation`
 * input files is 100 MB. We target a bit lower to leave headroom for any
 * encoding-overhead drift between our per-line estimate and the real JSONL.
 *
 * 5 MB of headroom is plenty given that {@link MAX_BYTES_PER_PRODUCT} is
 * already a measured upper bound (not an average) — see that constant's
 * docs. Picking a tighter cap here lets large runs pack the same data into
 * fewer chunks and avoids the surprising "my data fits in 5 × 100 MB but I
 * got 6 chunks" UX from when this was 90 MB.
 */
export const BULK_MAX_BYTES_PER_CHUNK = 95 * 1024 * 1024; // 95 MB

/**
 * Upper bound on the serialized JSONL-line size for a single `productCreate`
 * input — used by the chunk planner as the per-product byte estimate.
 *
 * Measured empirically across variant counts (1, 5, 10, 25, 50, 100):
 * average ~3.0 KB, max observed 3441 bytes. Variant count barely matters
 * because `productCreate` only carries `productOptions` (option values) —
 * Shopify generates the actual variants. We round the observed max up to
 * 3.6 KB for ~7% headroom against drift in the generator (longer
 * descriptions, extra tags, new metafields).
 *
 * KEEP THIS A REAL UPPER BOUND. The planner uses it to ensure no chunk
 * exceeds {@link BULK_MAX_BYTES_PER_CHUNK} after serialization. If you
 * inflate it past true worst-case, large runs will create extra chunks
 * they don't need.
 */
export const MAX_BYTES_PER_PRODUCT = 3686; // 3.6 KB

/** Max products that will safely fit in a single {@link BULK_MAX_BYTES_PER_CHUNK} chunk. */
export const MAX_PRODUCTS_PER_CHUNK = Math.floor(
  BULK_MAX_BYTES_PER_CHUNK / MAX_BYTES_PER_PRODUCT,
); // ~23,040

/**
 * Batch-size sweet spot for each bulk operation. Below this, splitting work
 * into more operations tends to add overhead without buying more parallelism.
 */
const BULK_PER_OP_SWEET_SPOT = 1_000;

/** Product count at which using all {@link MAX_BULK_OPS} operations is clearly best. */
export const BULK_FULL_PARALLELISM_THRESHOLD = MAX_BULK_OPS * BULK_PER_OP_SWEET_SPOT; // 5 000

/**
 * Recommend how many bulk operations to run in parallel for a given product count.
 *
 * The aim is to use as many operations as possible while still giving each one
 * a reasonably sized batch — small batches don't scale as well. At or above
 * {@link BULK_FULL_PARALLELISM_THRESHOLD}, we always use all {@link MAX_BULK_OPS} ops.
 */
export function recommendedOperationsCount(productCount: number): number {
  if (productCount <= 0) return 1;
  return Math.min(
    MAX_BULK_OPS,
    Math.max(1, Math.floor(productCount / BULK_PER_OP_SWEET_SPOT)),
  );
}

/**
 * Plan for a single bulk-operation chunk — just the product range it covers,
 * not the serialized JSONL. We materialize JSONL on-demand per chunk so we
 * never hold more than a few chunks (~90 MB each) in memory at once.
 */
export interface ChunkPlan {
  index: number;
  /** Inclusive */
  productStart: number;
  /** Exclusive */
  productEnd: number;
  /** Estimated serialized-JSONL size for this chunk. */
  estimatedBytes: number;
}

export interface BenchmarkPlan {
  productCount: number;
  variantsPerProduct: number;
  benchmarkTag?: string;
  /** Ordered list of chunks. Up to {@link MAX_BULK_OPS} run at once; the rest queue. */
  chunks: ChunkPlan[];
  /** Estimated total JSONL size across all chunks. */
  estimatedTotalBytes: number;
}

/**
 * Plan how to split `productCount` products across bulk operations, obeying
 * both the {@link BULK_MAX_BYTES_PER_CHUNK} file-size ceiling and the
 * {@link MAX_BULK_OPS} per-chunk parallelism sweet spot.
 *
 * The returned plan contains product ranges only — JSONL is generated later
 * per chunk, on demand, so memory usage stays flat regardless of scale.
 *
 * Strategy:
 *  1. Start with the preferred ops count (`operationsCount || recommended`).
 *  2. If the resulting per-op byte budget exceeds {@link BULK_MAX_BYTES_PER_CHUNK},
 *     split into more chunks. Extra chunks beyond {@link MAX_BULK_OPS} queue up
 *     and start as earlier ops finish.
 */
export function planBenchmarkChunks(
  productCount: number,
  variantsPerProduct: number,
  operationsCount?: number,
  benchmarkTag?: string,
): BenchmarkPlan {
  const bytesPerProduct = MAX_BYTES_PER_PRODUCT;
  const estimatedTotalBytes = productCount * bytesPerProduct;

  // Start with the preferred number of ops, then grow if any chunk would
  // overflow the staged-upload size cap.
  const preferredOps = operationsCount ?? recommendedOperationsCount(productCount);
  const sizeBoundedChunks = Math.ceil(estimatedTotalBytes / BULK_MAX_BYTES_PER_CHUNK);
  const numChunks = Math.max(1, Math.min(productCount, Math.max(preferredOps, sizeBoundedChunks)));

  const chunks: ChunkPlan[] = [];
  const perChunk = Math.ceil(productCount / numChunks);
  for (let i = 0; i < numChunks; i++) {
    const start = i * perChunk;
    const end = Math.min(start + perChunk, productCount);
    if (start >= end) break;
    chunks.push({
      index: i,
      productStart: start,
      productEnd: end,
      estimatedBytes: (end - start) * bytesPerProduct,
    });
  }

  // Parameters captured on the plan so downstream code (generator, uploader)
  // can reconstruct any chunk's JSONL without threading these separately.
  return {
    productCount,
    variantsPerProduct,
    benchmarkTag,
    chunks,
    estimatedTotalBytes,
  };
}

/**
 * Materialize a single chunk of the plan into a JSONL string. Safe to call
 * concurrently for different chunks; each call only holds the products for
 * that chunk in memory.
 */
export function materializeChunk(
  plan: BenchmarkPlan,
  chunkIndex: number,
  handlePrefix?: string,
): {
  jsonl: string;
  bytes: number;
  productCount: number;
} {
  const chunk = plan.chunks[chunkIndex];
  if (!chunk) throw new Error(`Chunk ${chunkIndex} not in plan`);
  const lines: string[] = new Array(chunk.productEnd - chunk.productStart);
  for (let i = chunk.productStart, j = 0; i < chunk.productEnd; i++, j++) {
    lines[j] = JSON.stringify({
      input: generateProduct(i, plan.variantsPerProduct, plan.benchmarkTag, handlePrefix),
    });
  }
  const jsonl = lines.join("\n");
  return { jsonl, bytes: Buffer.byteLength(jsonl, "utf8"), productCount: lines.length };
}

/**
 * Generate benchmark data: an array of products for sync, and JSONL chunks for bulk.
 *
 * This eagerly materializes every chunk in memory — it's fine for small-to-
 * medium benchmarks (up to ~100k products) but starts to hurt memory for
 * very large runs. For those, prefer {@link planBenchmarkChunks} +
 * {@link materializeChunk} and stream chunks to upload one at a time.
 *
 * @param operationsCount Number of bulk operations (1..MAX_BULK_OPS). Defaults
 * to the recommended value from `recommendedOperationsCount(count)`.
 */
export function generateBenchmarkData(
  count: number,
  variantsPerProduct: number,
  operationsCount?: number,
  benchmarkTag?: string,
): GeneratedBenchmarkData {
  const products: ProductCreateInput[] = [];

  for (let i = 0; i < count; i++) {
    products.push(generateProduct(i, variantsPerProduct, benchmarkTag));
  }

  const jsonlLines = products.map((p) => JSON.stringify({ input: p }));
  const jsonl = jsonlLines.join("\n");

  const plan = planBenchmarkChunks(count, variantsPerProduct, operationsCount, benchmarkTag);
  const jsonlChunks: string[] = plan.chunks.map((c) =>
    jsonlLines.slice(c.productStart, c.productEnd).join("\n"),
  );

  return { products, jsonl, jsonlChunks };
}

/**
 * Lazily generate ProductCreateInput objects for the sync path. The sync
 * runner iterates over this async-style so we never hold all products in
 * memory at the same time (important for 500k+ runs).
 */
export function* iterateProducts(
  plan: BenchmarkPlan,
  handlePrefix?: string,
): Generator<ProductCreateInput> {
  for (let i = 0; i < plan.productCount; i++) {
    yield generateProduct(i, plan.variantsPerProduct, plan.benchmarkTag, handlePrefix);
  }
}

/** Generate a single product at a given index — useful for sync streaming. */
export function generateProductAt(
  plan: BenchmarkPlan,
  index: number,
  handlePrefix?: string,
): ProductCreateInput {
  return generateProduct(index, plan.variantsPerProduct, plan.benchmarkTag, handlePrefix);
}

/* ------------------------------------------------------------------ */
/*  Exports for testing / display                                      */
/* ------------------------------------------------------------------ */

export { randomFrom, factorizeVariants };
