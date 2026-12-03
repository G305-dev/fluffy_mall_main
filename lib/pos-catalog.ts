import { hasVariants } from "@/lib/product-availability";
import type { Product } from "@/lib/types";

export type PosCatalogItem = {
  key: string;
  productId: string;
  variantId?: string;
  name: string;
  variantName?: string;
  barcode?: string;
  category: string;
  stock: number;
  price: number;
  image: string;
  unit: string;
};

/** Return only the fields the POS needs; never send cost or admin-only data. */
export function toPosCatalogItems(products: Product[]): PosCatalogItem[] {
  return products.flatMap((product) => {
    const unit = product.unit || "pcs";
    if (hasVariants(product)) {
      return (product.variants || []).map((variant) => ({
        key: `${product.id}:${variant.id}`,
        productId: product.id,
        variantId: variant.id,
        name: product.name,
        variantName: variant.name,
        barcode: variant.barcode,
        category: product.category,
        stock: variant.stock,
        price: variant.price,
        image: variant.image || product.images?.[0] || "/images/product-placeholder.svg",
        unit,
      }));
    }
    return [{
      key: product.id,
      productId: product.id,
      name: product.name,
      barcode: product.barcode,
      category: product.category,
      stock: product.stock,
      price: product.price,
      image: product.images?.[0] || "/images/product-placeholder.svg",
      unit,
    }];
  });
}
