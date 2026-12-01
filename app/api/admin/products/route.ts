import {
  NextRequest,
  NextResponse,
} from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import {
  getProducts,
  getProductById,
} from "@/lib/db";
import { getAdminCategories } from "@/lib/admin-categories";
import { deleteProductCost, saveProductCost } from "@/lib/product-costs";
import { isProductUnit } from "@/lib/product-units";
import { COLLECTIONS, getDb } from "@/lib/mongo";
import { parseStockQuantity, parseLowStockThreshold, isThresholdUnset } from "@/lib/stock-validation";
import { notClaimedFilter, revisionOf, revisionFilter, touchInc, touchOn } from "@/lib/inventory/product-touch";
import { deleteProductIfUnused } from "@/lib/inventory/product-deletion";
import type {
  CategorySlug,
  Product,
  ProductVariant,
} from "@/lib/types";

const DELIVERY_TIMES =
  "Lagos delivery: 1–2 working days. Nationwide delivery: 3–5 working days.";

function slugify(text: string) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function parseProductImages(
  input: unknown
): string[] {
  if (Array.isArray(input)) {
    const images = input
      .filter(
        (value): value is string =>
          typeof value === "string"
      )
      .map((value) => value.trim())
      .filter(Boolean);

    if (images.length === 0) {
      throw new Error(
        "At least one product image is required."
      );
    }

    return Array.from(new Set(images));
  }

  const image = String(input ?? "").trim();

  if (!image) {
    throw new Error(
      "At least one product image is required."
    );
  }

  return [image];
}

function parseVariants(
  input: unknown,
  productId: string
): ProductVariant[] {
  if (!Array.isArray(input)) {
    return [];
  }

  const variants: ProductVariant[] = [];
  const usedCombinations = new Set<string>();

  for (
    let index = 0;
    index < input.length;
    index++
  ) {
    const item = input[index];

    if (!item || typeof item !== "object") {
      continue;
    }

    const raw = item as Record<string, unknown>;

    const size = String(
      raw.size ?? ""
    ).trim();

    const color = String(
      raw.color ?? ""
    ).trim();

    const image = String(
      raw.image ?? ""
    ).trim();

    const rawPrice = String(
      raw.price ?? ""
    ).trim();

    const rawStock = String(
      raw.stock ?? ""
    ).trim();

    if (
      !size &&
      !color &&
      !image &&
      !rawPrice &&
      !rawStock
    ) {
      continue;
    }

    if (!size && !color) {
      throw new Error(
        `Variant ${index + 1} needs a size or a color.`
      );
    }

    if (!image) {
      throw new Error(
        `Variant ${index + 1} needs an image.`
      );
    }

    const price = Number(raw.price);

    if (
      !Number.isFinite(price) ||
      price <= 0
    ) {
      throw new Error(
        `Variant ${index + 1} has an invalid price.`
      );
    }

    /*
     * Strict: a blank, fractional or negative quantity is an error, not a
     * silent zero. The previous `Number(raw.stock ?? 0)` accepted "abc" as 0.
     */
    let stock: number;
    try {
      stock = parseStockQuantity(raw.stock, `Variant ${index + 1} stock`);
    } catch (error) {
      throw new Error((error as Error).message);
    }

    const combinationKey =
      `${size.toLowerCase()}|${color.toLowerCase()}`;

    if (
      usedCombinations.has(combinationKey)
    ) {
      throw new Error(
        `Variant ${
          index + 1
        } duplicates another size and color combination.`
      );
    }

    usedCombinations.add(combinationKey);

    variants.push({
      id: `${productId}-variant-${index + 1}`,
      name: [size, color]
        .filter(Boolean)
        .join(" / "),
      size: size || undefined,
      color: color || undefined,
      price,
      stock,
      image,
    });
  }

  return variants;
}

export async function POST(
  req: NextRequest
) {
  if (!await isAdminAuthed()) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const body = await req.json();

  const name = String(
    body.name || ""
  ).trim();

  if (!name) {
    return NextResponse.json(
      {
        error: "Product name is required.",
      },
      { status: 400 }
    );
  }

  const price = Number(body.price);

  if (
    !Number.isFinite(price) ||
    price <= 0
  ) {
    return NextResponse.json(
      {
        error: "Enter a valid price.",
      },
      { status: 400 }
    );
  }

  const category =
    String(body.category || "") as CategorySlug;

  if (!(await getAdminCategories()).some((item) => item.slug === category)) {
    return NextResponse.json(
      {
        error: "Unknown category.",
      },
      { status: 400 }
    );
  }

  let images: string[];

  try {
    images = parseProductImages(
      body.images !== undefined
        ? body.images
        : body.image
    );
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Product images are invalid.",
      },
      { status: 400 }
    );
  }

  const products = await getProducts();

  const baseSlug =
    slugify(name) || "product";

  let slug = baseSlug;
  let counter = 2;

  while (
    products.some(
      (product) => product.slug === slug
    )
  ) {
    slug = `${baseSlug}-${counter++}`;
  }

  const productId = `p-${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 6)}`;

  let variants: ProductVariant[];

  try {
    variants = parseVariants(
      body.variants,
      productId
    );
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Invalid product variants.",
      },
      { status: 400 }
    );
  }

  const product: Product = {
    id: productId,
    slug,
    name,

    price,
    category,

    featured: Boolean(body.featured),
    bestseller: Boolean(body.bestseller),

    stock: parseStockQuantity(body.stock, "Total stock"),

    /*
     * Threshold: absent means "leave it alone"; an explicit blank or null
     * means "clear it and fall back to the default"; anything else must parse.
     */
    ...(body.lowStockThreshold === undefined
      ? {}
      : body.lowStockThreshold === null || String(body.lowStockThreshold).trim() === ""
        ? { lowStockThreshold: null }
        : { lowStockThreshold: parseLowStockThreshold(body.lowStockThreshold, "Low-stock threshold") }),

    images,

    short: String(
      body.short || ""
    ).trim(),

    description: String(
      body.description || ""
    ).trim(),

    variants,

    deliveryNote: [
      DELIVERY_TIMES,
      String(
        body.deliveryNote || ""
      ).trim(),
    ]
      .filter(Boolean)
      .join(" "),
  };

  /*
   * Insert this one product. Rewriting the catalogue here would re-write every
   * quantity from a snapshot taken before the request, undoing any sale that
   * landed in between.
   */
  await (await getDb()).collection(COLLECTIONS.PRODUCTS).insertOne({
    ...product,
    // New products sort first, matching the previous unshift behaviour.
    sortOrder: -1,
  });

  return NextResponse.json(
    { product },
    { status: 201 }
  );
}


export async function PATCH(
  req: NextRequest
) {
  if (!await isAdminAuthed()) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const body = await req.json();
  const products = await getProducts();

  if (body.unit !== undefined && !isProductUnit(body.unit)) {
    return NextResponse.json({ error: "Choose a valid unit." }, { status: 400 });
  }
  const cost = body.purchaseCost;
  if (cost !== undefined && (
    (typeof cost !== "string" && typeof cost !== "number") ||
    String(cost).trim() === "" || !Number.isFinite(Number(cost)) || Number(cost) < 0
  )) {
    return NextResponse.json({ error: "Purchase cost must be zero or more." }, { status: 400 });
  }

  const index = products.findIndex(
    (product) => product.id === body.id
  );

  if (index < 0) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404 }
    );
  }

  const originalProduct = products[index];
  let variants =
    originalProduct.variants;

  if (Array.isArray(body.variants)) {
    try {
      variants = parseVariants(
        body.variants,
        products[index].id
      );
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Invalid product variants.",
        },
        { status: 400 }
      );
    }

    /*
     * Product editing may change option descriptions and prices, but stock
     * changes go through the adjustment endpoint. This prevents a stale form
     * from restoring quantities sold after the page was opened.
     */
    const currentVariants = products[index].variants || [];
    const currentById = new Map(currentVariants.map((variant) => [variant.id, variant]));
    for (const variant of variants) {
      const current = currentById.get(variant.id);
      if (current) {
        if (variant.stock !== current.stock) {
          return NextResponse.json(
            { error: "Option stock changed or was edited. Use Inventory → Adjust stock, then reload this product." },
            { status: 409 }
          );
        }
        variant.stock = current.stock;
      } else if (variant.stock !== 0) {
        return NextResponse.json(
          { error: "New options must start at zero stock. Add their quantity with Inventory → Adjust stock." },
          { status: 409 }
        );
      }
    }

    const retainedIds = new Set(variants.map((variant) => variant.id));
    const removedIds = currentVariants.map((variant) => variant.id).filter((id) => !retainedIds.has(id));
    if (removedIds.length) {
      const db = await getDb();
      const [ordersUsing, heldOptions] = await Promise.all([
        db.collection(COLLECTIONS.ORDERS).countDocuments({
          items: { $elemMatch: { productId: products[index].id, variantId: { $in: removedIds } } },
        }),
        db.collection(COLLECTIONS.RESERVATIONS).countDocuments({
          lines: { $elemMatch: { productId: products[index].id, variantId: { $in: removedIds } } },
          status: { $in: ["active", "consuming", "held"] },
          expiresAt: { $gt: new Date() },
        }),
      ]);
      if (ordersUsing || heldOptions) {
        return NextResponse.json(
          { error: "These options are used by an order or an active checkout hold and cannot be removed." },
          { status: 409 }
        );
      }
    }
  }

  let nextCategory: CategorySlug =
    products[index].category;

  if (body.category !== undefined) {
    const requestedCategory =
      String(body.category).trim() as CategorySlug;

    if (!(await getAdminCategories()).some((item) => item.slug === requestedCategory)) {
      return NextResponse.json(
        { error: "Unknown category." },
        { status: 400 }
      );
    }

    nextCategory = requestedCategory;
  }

  let nextImages =
    products[index].images || [];

  if (body.images !== undefined) {
    try {
      nextImages = parseProductImages(
        body.images
      );
    } catch (error) {
      return NextResponse.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Product images are invalid.",
        },
        { status: 400 }
      );
    }
  } else if (
    typeof body.image === "string" &&
    body.image.trim()
  ) {
    /*
     * Backward compatibility for old callers that
     * still send one image.
     */
    nextImages = [
      body.image.trim(),
      ...nextImages.slice(1),
    ];
  }

  products[index] = {
    ...products[index],

    name:
      body.name !== undefined
        ? String(body.name).trim()
        : products[index].name,

    price: Number(
      body.price ?? products[index].price
    ),

    stock: variants.length
      ? variants.reduce((sum, variant) => sum + variant.stock, 0)
      : parseStockQuantity(
          body.stock === undefined ? products[index].stock : body.stock,
          "Total stock"
        ),

    category: nextCategory,
    unit: body.unit !== undefined ? body.unit : products[index].unit,

    featured:
      body.featured !== undefined
        ? Boolean(body.featured)
        : products[index].featured,

    bestseller:
      body.bestseller !== undefined
        ? Boolean(body.bestseller)
        : products[index].bestseller,

    images: nextImages,
    variants,
  };

  if (Array.isArray(body.variants) && body.stock !== undefined) {
    return NextResponse.json(
      { error: "Variable-product stock is maintained per option. Use Inventory → Adjust stock." },
      { status: 400 }
    );
  }

  if (!variants.length && body.stock !== undefined) {
    let requestedStock: number;
    try {
      requestedStock = parseStockQuantity(body.stock, "Total stock");
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 400 });
    }
    if (requestedStock !== originalProduct.stock) {
      return NextResponse.json(
        { error: "Product stock is maintained in Inventory → Adjust stock. Reload this product before editing." },
        { status: 409 }
      );
    }
  }

  /*
   * Write only the fields this form owns, straight to the one document.
   *
   * The previous implementation rebuilt the whole catalogue from a snapshot
   * read a moment earlier, which re-wrote every product — including quantities
   * that a checkout had decremented in between. That silently returned sold
   * stock to the shelf. Never re-introduce a catalogue-wide write here.
   */
  const updated = products[index];
  const productPatch: Record<string, unknown> = {
    name: updated.name,
    price: updated.price,
    stock: updated.stock,
    category: updated.category,
    unit: updated.unit,
    featured: updated.featured,
    bestseller: updated.bestseller,
    images: updated.images,
    variants: updated.variants,
  };

  // Only touch fields the caller actually supplied, so this request cannot
  // clear a setting another screen owns.
  if (body.short !== undefined) productPatch.short = String(body.short).trim();
  if (body.description !== undefined) productPatch.description = String(body.description).trim();
  if (body.deliveryNote !== undefined) {
    productPatch.deliveryNote = [
      DELIVERY_TIMES,
      String(body.deliveryNote).trim(),
    ]
      .filter(Boolean)
      .join(" ");
  }
  if (body.lowStockThreshold !== undefined) {
    productPatch.lowStockThreshold =
      body.lowStockThreshold === null || String(body.lowStockThreshold).trim() === ""
        ? null
        : parseLowStockThreshold(body.lowStockThreshold, "Low-stock threshold");
  }

  /*
   * An admin edit bumps the product's revision **in the same update** as the
   * change. This is what stops an import rollback from later restoring a
   * pre-import value over the top of a hand-made edit: the rollback compares
   * the revision it wrote against the current one, and they no longer match.
   *
   * A product claimed by an in-flight rollback is refused outright — the row
   * is about to be removed, so an edit would be silently discarded.
   */
  const db = await getDb();
  const expectedRevision = revisionOf(originalProduct as unknown as Record<string, unknown>);
  const writeResult = await db.collection(COLLECTIONS.PRODUCTS).updateOne(
    { id: updated.id, ...revisionFilter(expectedRevision), ...notClaimedFilter() },
    {
      $set: { ...productPatch, ...touchOn("admin_edit") },
      ...(body.category !== undefined ? { $unset: { subcategory: "" } } : {}),
      $inc: touchInc(),
    }
  );

  if (writeResult.matchedCount === 0) {
    const stillThere = await (await getDb())
      .collection(COLLECTIONS.PRODUCTS)
      .findOne({ id: updated.id });

    if (stillThere) {
      return NextResponse.json(
        {
          error:
            "This product changed while you were editing it or is being removed by an import rollback. Reload it before saving.",
        },
        { status: 409 }
      );
    }

    return NextResponse.json({ error: "This product no longer exists." }, { status: 409 });
  }

  if (cost !== undefined) await saveProductCost(updated.id, Number(cost));

  // A legacy product may still have a stored subtype until migration.
  // Saving an explicit flat category clears it in MongoDB too; $set
  // alone would leave the old field behind.
  if (body.category !== undefined) {
    delete (
      products[index] as Product & {
        subcategory?: unknown;
      }
    ).subcategory;
  }

  return NextResponse.json({
    product: products[index],
  });
}

export async function DELETE(
  req: NextRequest
) {
  if (!await isAdminAuthed()) {
    return NextResponse.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  const body = await req.json();
  const id = String(body.id || "");
  const db = await getDb();

  const product = await getProductById(id);

  if (!product) {
    return NextResponse.json(
      { error: "Not found" },
      { status: 404 }
    );
  }

  const deletion = await deleteProductIfUnused(db, id);
  if (deletion.status === "missing") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (deletion.status === "blocked") {
    return NextResponse.json({ error: deletion.reason }, { status: 409 });
  }

  await deleteProductCost(id).catch((error) => console.error("[delete product cost]", error));

  return NextResponse.json({
    ok: true,
    removed: id,
  });
}
