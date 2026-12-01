import { categoryName } from "@/lib/categories";
import type { Product } from "@/lib/types";
import {
  DEFAULT_LOW_STOCK_THRESHOLD,
  effectiveThreshold,
  parseStockQuantity,
  stockLevel,
  type StockLevel,
} from "@/lib/stock-validation";

/** Kept for existing callers: the default when nothing is configured. */
export const LOW_STOCK_LIMIT = DEFAULT_LOW_STOCK_THRESHOLD;

/**
 * The alert level that applies to one option: its own setting, then the
 * product's, then the default of five.
 */
export function thresholdOf(
  product: Pick<Product, "lowStockThreshold">,
  variant?: { lowStockThreshold?: number | null } | null
): number {
  return effectiveThreshold({
    variantThreshold: variant?.lowStockThreshold,
    productThreshold: product.lowStockThreshold,
  });
}

export type InventoryItem = {
  key: string;
  productId: string;
  productName: string;
  variantName: string;
  variantId?: string;
  category: string;
  categoryLabel: string;
  barcode: string;
  stock: number;
  price: number;
  /** The threshold that applies to this row. */
  threshold: number;
  level: StockLevel;
};

/**
 * A stored quantity is shown as-is. A corrupt value is reported as 0 for
 * display rather than crashing the screen, but nothing here writes to the
 * database, so no bad value is ever created by reading.
 */
function displayStock(value: unknown): number {
  try {
    return parseStockQuantity(value);
  } catch {
    return 0;
  }
}

// Count variants instead of their parent when variants exist so units are not
// double-counted.
export function toInventoryItems(products: Product[]): InventoryItem[] {
  return products.flatMap((product) => {
    const shared = {
      productId: product.id,
      productName: product.name,
      category: product.category,
      categoryLabel: categoryName(product.category),
    };

    if (product.variants?.length) {
      return product.variants.map((variant, index) => {
        const stock = displayStock(variant.stock);
        const threshold = effectiveThreshold({
          variantThreshold: variant.lowStockThreshold,
          productThreshold: product.lowStockThreshold,
        });
        return {
          ...shared,
          key: `${product.id}:${variant.id || index}`,
          variantName: variant.name || "Option",
          variantId: variant.id,
          barcode: String(variant.barcode ?? "").trim(),
          stock,
          price: displayStock(variant.price) || displayStock(product.price),
          threshold,
          level: stockLevel(stock, threshold),
        };
      });
    }

    const stock = displayStock(product.stock);
    const threshold = effectiveThreshold({
      productThreshold: product.lowStockThreshold,
    });
    return [{
      ...shared,
      key: product.id,
      variantName: "",
      barcode: String(product.barcode ?? "").trim(),
      stock,
      price: displayStock(product.price),
      threshold,
      level: stockLevel(stock, threshold),
    }];
  });
}

export type { StockLevel };

/** Re-exported so existing imports keep working. */
export { stockLevel };

export function summarizeInventory(items: InventoryItem[]) {
  const summary = {
    options: items.length,
    units: 0,
    healthy: 0,
    low: 0,
    out: 0,
    coded: 0,
    threshold: DEFAULT_LOW_STOCK_THRESHOLD,
  };

  for (const item of items) {
    summary.units += item.stock;
    if (item.level === "low") summary.low += 1;
    else if (item.level === "out") summary.out += 1;
    else summary.healthy += 1;
    if (item.barcode) summary.coded += 1;
  }

  return { ...summary, attention: summary.low + summary.out };
}
