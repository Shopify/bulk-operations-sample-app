/**
 * Metafield workload generator for benchmarking metafieldsSet mutation
 *
 * metafieldsSet supports up to 25 metafields per operation, allowing for
 * larger payloads compared to productCreate.
 */

export interface MetafieldsSetInput {
  metafields: Array<{
    ownerId: string;
    namespace: string;
    key: string;
    type: string;
    value: string;
  }>;
}

/**
 * Generates metafield operations for benchmarking
 * Creates realistic metafields for products with various data types
 */
export class MetafieldWorkload {
  private readonly metafieldsPerOperation: number;
  private readonly productId: string;

  constructor(
    private readonly count: number,
    productId: string,
    metafieldsPerOperation: number = 25 // Max allowed by metafieldsSet
  ) {
    this.metafieldsPerOperation = Math.min(metafieldsPerOperation, 25);
    this.productId = productId;
  }

  /**
   * Generate metafield operations for synchronous API
   */
  *generateSync(): Generator<MetafieldsSetInput> {
    const operationCount = Math.ceil(this.count / this.metafieldsPerOperation);

    for (let i = 0; i < operationCount; i++) {
      const remainingMetafields = this.count - (i * this.metafieldsPerOperation);
      const metafieldsInThisOp = Math.min(this.metafieldsPerOperation, remainingMetafields);
      yield this.generateMetafieldsOperation(i, metafieldsInThisOp);
    }
  }

  /**
   * Generate metafield operations for bulk operations (all as JSONL)
   */
  generateBulk(): string[] {
    const lines: string[] = [];
    const operationCount = Math.ceil(this.count / this.metafieldsPerOperation);

    for (let i = 0; i < operationCount; i++) {
      const remainingMetafields = this.count - (i * this.metafieldsPerOperation);
      const metafieldsInThisOp = Math.min(this.metafieldsPerOperation, remainingMetafields);
      const operation = this.generateMetafieldsOperation(i, metafieldsInThisOp);
      const jsonl = JSON.stringify(operation);
      lines.push(jsonl);
    }

    return lines;
  }

  /**
   * Generate a single metafieldsSet operation with multiple metafields
   * All metafields in this operation target the same product
   */
  private generateMetafieldsOperation(operationIndex: number, metafieldCount: number): MetafieldsSetInput {
    const metafields: MetafieldsSetInput["metafields"] = [];

    for (let i = 0; i < metafieldCount; i++) {
      const globalIndex = (operationIndex * this.metafieldsPerOperation) + i;
      metafields.push(this.generateMetafield(this.productId, globalIndex));
    }

    return { metafields };
  }

  /**
   * Generate a single metafield with realistic data
   */
  private generateMetafield(ownerId: string, index: number): MetafieldsSetInput["metafields"][0] {
    const rand = Math.random().toString(36).substring(7);

    // Rotate through different metafield types for variety
    const metafieldTypes = [
      // Text fields
      {
        namespace: "product_details",
        key: `material_${rand}`,
        type: "single_line_text_field",
        value: ["Cotton", "Polyester", "Wool", "Silk", "Linen"][index % 5]!,
      },
      {
        namespace: "product_details",
        key: `care_instructions_${rand}`,
        type: "multi_line_text_field",
        value: "Machine wash cold\\nTumble dry low\\nDo not bleach\\nIron on low heat if needed",
      },
      {
        namespace: "product_details",
        key: `origin_${rand}`,
        type: "single_line_text_field",
        value: ["USA", "Canada", "Mexico", "China", "India"][index % 5]!,
      },
      // Number fields
      {
        namespace: "measurements",
        key: `weight_kg_${rand}`,
        type: "number_decimal",
        value: (0.5 + Math.random() * 5).toFixed(2),
      },
      {
        namespace: "measurements",
        key: `length_cm_${rand}`,
        type: "number_integer",
        value: String(Math.floor(10 + Math.random() * 100)),
      },
      // Date fields
      {
        namespace: "inventory",
        key: `restocked_date_${rand}`,
        type: "date",
        value: new Date(Date.now() - Math.random() * 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]!,
      },
      {
        namespace: "inventory",
        key: `expiry_date_${rand}`,
        type: "date",
        value: new Date(Date.now() + Math.random() * 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]!,
      },
      // Boolean fields
      {
        namespace: "features",
        key: `is_featured_${rand}`,
        type: "boolean",
        value: String(index % 3 === 0),
      },
      {
        namespace: "features",
        key: `is_bestseller_${rand}`,
        type: "boolean",
        value: String(index % 4 === 0),
      },
      // JSON field
      {
        namespace: "specifications",
        key: `dimensions_${rand}`,
        type: "json",
        value: JSON.stringify({
          length: Math.floor(10 + Math.random() * 50),
          width: Math.floor(10 + Math.random() * 50),
          height: Math.floor(5 + Math.random() * 30),
          unit: "cm"
        }),
      },
      // Rating field
      {
        namespace: "reviews",
        key: `average_rating_${rand}`,
        type: "rating",
        value: JSON.stringify({
          value: (3 + Math.random() * 2).toFixed(1),
          scale_min: "1.0",
          scale_max: "5.0"
        }),
      },
      // Money field
      {
        namespace: "pricing",
        key: `msrp_${rand}`,
        type: "money",
        value: JSON.stringify({
          amount: (50 + Math.random() * 200).toFixed(2),
          currency_code: "USD"
        }),
      },
    ];

    // Select metafield type based on index for variety
    const selectedType = metafieldTypes[index % metafieldTypes.length]!;

    return {
      ownerId,
      namespace: selectedType.namespace,
      key: selectedType.key,
      type: selectedType.type,
      value: selectedType.value,
    };
  }
}
