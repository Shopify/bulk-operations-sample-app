/**
 * Product workload generator for benchmarking
 */

export interface ProductOptionInput {
  name: string;
  values: Array<{ name: string }>;
}

export interface MetafieldInput {
  namespace: string;
  key: string;
  type: string;
  value: string;
}

export interface ProductInput {
  title: string;
  descriptionHtml?: string;
  vendor?: string;
  productType?: string;
  tags?: string[];
  status?: string;
  productOptions?: ProductOptionInput[];
  metafields?: MetafieldInput[];
}

/**
 * Generates test products for benchmarking
 */
export class ProductWorkload {
  constructor(private readonly count: number) {}

  /**
   * Generate products for synchronous API (one at a time)
   */
  *generateSync(): Generator<ProductInput> {
    for (let i = 0; i < this.count; i++) {
      yield this.generateProduct(i);
    }
  }

  /**
   * Generate products for bulk operations (all as JSONL)
   */
  generateBulk(): string[] {
    const lines: string[] = [];

    for (let i = 0; i < this.count; i++) {
      const product = this.generateProduct(i);
      // Wrap in mutation format for bulk operations
      const jsonl = JSON.stringify({ input: product });
      lines.push(jsonl);
    }

    return lines;
  }

  /**
   * Generate a single test product with realistic variants, options, and metafields
   */
  private generateProduct(index: number): ProductInput {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).substring(7);

    // Rotate through different product categories for variety
    const categories = [
      { type: "Apparel", vendor: "Fashion Co" },
      { type: "Electronics", vendor: "Tech Supply" },
      { type: "Home & Garden", vendor: "Living Goods" },
      { type: "Sports & Outdoors", vendor: "Active Life" },
      { type: "Beauty & Health", vendor: "Wellness Brand" },
    ];
    const category = categories[index % categories.length]!;

    // Generate realistic metafields
    const metafields: MetafieldInput[] = [
      {
        namespace: "custom",
        key: "material",
        type: "single_line_text_field",
        value: index % 2 === 0 ? "Cotton" : "Polyester",
      },
      {
        namespace: "custom",
        key: "care_instructions",
        type: "multi_line_text_field",
        value: "Machine wash cold. Tumble dry low. Do not bleach.",
      },
      {
        namespace: "custom",
        key: "origin_country",
        type: "single_line_text_field",
        value: index % 3 === 0 ? "USA" : index % 3 === 1 ? "Canada" : "Mexico",
      },
      {
        namespace: "custom",
        key: "weight_kg",
        type: "number_decimal",
        value: (0.5 + Math.random() * 2).toFixed(2),
      },
    ];

    // Generate product options (Color and Size)
    const productOptions: ProductOptionInput[] = [
      {
        name: "Color",
        values: [
          { name: "Red" },
          { name: "Blue" },
          { name: "Green" },
        ],
      },
      {
        name: "Size",
        values: [
          { name: "Small" },
          { name: "Medium" },
          { name: "Large" },
        ],
      },
    ];

    return {
      title: `${category.type} Item ${index + 1} ${rand}`,
      descriptionHtml: `
        <h2>Premium ${category.type} Product</h2>
        <p>Experience the quality of our benchmark ${category.type.toLowerCase()} product,
        crafted with attention to detail and designed for performance testing.</p>
        <ul>
          <li>High-quality construction</li>
          <li>Multiple color options available</li>
          <li>Available in various sizes</li>
          <li>Perfect for benchmarking scenarios</li>
        </ul>
        <p><strong>Created:</strong> ${new Date(timestamp).toISOString()}</p>
        <p><strong>Product ID:</strong> ${rand}</p>
      `,
      vendor: category.vendor,
      productType: category.type,
      tags: ["benchmark", "test", category.type.toLowerCase(), `batch-${Math.floor(index / 10)}`],
      status: "ACTIVE",
      productOptions,
      metafields,
    };
  }

  /**
   * Get total count
   */
  getCount(): number {
    return this.count;
  }
}
