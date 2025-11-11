/**
 * Product workload generator for benchmarking
 */

export interface ProductInput {
  title: string;
  descriptionHtml?: string;
  vendor?: string;
  productType?: string;
  tags?: string[];
  status?: string;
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
   * Generate a single test product
   */
  private generateProduct(index: number): ProductInput {
    const timestamp = Date.now();
    const rand = Math.random().toString(36).substring(7);

    return {
      title: `Benchmark Product ${index + 1} ${rand}`,
      descriptionHtml: `<p>This is a benchmark test product created at ${timestamp}</p>`,
      vendor: "Benchmark Vendor",
      productType: "Benchmark",
      tags: ["benchmark", "test", `batch-${Math.floor(index / 10)}`],
      status: "ACTIVE",
    };
  }

  /**
   * Get total count
   */
  getCount(): number {
    return this.count;
  }
}
