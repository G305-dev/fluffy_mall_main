import { randomUUID } from "crypto";
import { revalidatePath } from "next/cache";
import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthed } from "@/lib/auth";
import { getAdminCategories } from "@/lib/admin-categories";
import { getProducts } from "@/lib/db";
import { getDb, COLLECTIONS } from "@/lib/mongo";
import { saveProductCost, deleteProductCost } from "@/lib/product-costs";
import { BarcodeError, claimBarcode, code128Text, existingBarcodes, newBarcode } from "@/lib/product-barcodes";
import { isProductUnit } from "@/lib/product-units";
import type { Product, ProductVariant } from "@/lib/types";
import { parseLowStockThreshold } from "@/lib/stock-validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PLACEHOLDER = "/images/product-placeholder.svg";
const DELIVERY_TIMES = "Lagos delivery: 1–2 working days. Nationwide delivery: 3–5 working days.";

class ProductInputError extends Error {}

function text(value: unknown, label: string, max: number, required = false) {
  if (value !== undefined && typeof value !== "string") {
    throw new ProductInputError(`${label} must be text.`);
  }
  const result = (value || "").trim();
  if ((required && !result) || result.length > max) {
    throw new ProductInputError(`${label} ${required ? "is required and" : "must be"} ${max} characters or fewer.`);
  }
  return result;
}

function amount(value: unknown, label: string, allowZero = false) {
  if ((typeof value !== "string" && typeof value !== "number") || (typeof value === "string" && !value.trim())) {
    throw new ProductInputError(`Enter a ${label.toLowerCase()}.`);
  }
  const number = Number(value);
  if (!Number.isFinite(number) || (allowZero ? number < 0 : number <= 0)) {
    throw new ProductInputError(`${label} must be ${allowZero ? "zero or more" : "greater than zero"}.`);
  }
  return number;
}

function quantity(value: unknown, label: string) {
  const number = amount(value, label, true);
  if (!Number.isSafeInteger(number)) {
    throw new ProductInputError(`${label} must be a whole number.`);
  }
  return number;
}

function safeImage(raw: unknown) {
  if (typeof raw !== "string") throw new ProductInputError("Invalid product photo.");
  const url = raw.trim();
  if (/^\/images\/(?!.*(?:\.\.|%2e%2e|[?#]))[a-zA-Z0-9_./%() -]+$/i.test(url)) return url;
  if (/^https:\/\/[a-z0-9-]+\.public\.blob\.vercel-storage\.com\/[a-zA-Z0-9_./%()-]+$/i.test(url)) return url;
  throw new ProductInputError("Photo must be uploaded using the product photo section.");
}

function slugify(value: string) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "product";
}

// Existing callers may still send size/color; new form sends name/value pairs.
// The complete set is stored in variant.name so existing storefront, CSV/XLSX
// export/import and stock-sync code can all display it without a schema change.
function readOptionAttributes(raw: Record<string, unknown>, optionNumber: number) {
  if (raw.attributes === undefined) {
    const size = text(raw.size, `Option ${optionNumber} size`, 60);
    const color = text(raw.color, `Option ${optionNumber} colour`, 60);
    if (!size && !color) throw new ProductInputError(`Option ${optionNumber} needs an attribute.`);
    return {
      legacy: true,
      size,
      color,
      attributes: [
        ...(size ? [{ name: "Size", value: size }] : []),
        ...(color ? [{ name: "Colour", value: color }] : []),
      ],
    };
  }

  if (!Array.isArray(raw.attributes) || raw.attributes.length < 1 || raw.attributes.length > 6) {
    throw new ProductInputError(`Option ${optionNumber} needs between 1 and 6 attributes.`);
  }
  const names = new Set<string>();
  const attributes = raw.attributes.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ProductInputError(`Option ${optionNumber} attribute ${index + 1} is invalid.`);
    }
    const attribute = entry as Record<string, unknown>;
    const name = text(attribute.name, `Option ${optionNumber} attribute name`, 40, true);
    const value = text(attribute.value, `Option ${optionNumber} attribute value`, 60, true);
    const key = name.toLowerCase();
    if (names.has(key)) throw new ProductInputError(`Option ${optionNumber} repeats an attribute name.`);
    names.add(key);
    return { name, value };
  });
  return { legacy: false, size: "", color: "", attributes };
}

export async function POST(req: NextRequest) {
  if (!await isAdminAuthed()) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const input: unknown = await req.json();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ProductInputError("Send valid product details.");
    }
    const body = input as Record<string, unknown>;
    const productType = body.productType;
    if (productType !== "standard" && productType !== "variable") {
      throw new ProductInputError("Select Standard or Variable product.");
    }

    const name = text(body.name, "Product name", 200, true);
    const category = text(body.category, "Category", 80, true);
    const categories = await getAdminCategories();
    if (!categories.some((item) => item.slug === category)) {
      throw new ProductInputError("Choose a category from the list.");
    }
    const unit = body.unit;
    if (!isProductUnit(unit)) {
      throw new ProductInputError("Choose a valid unit of measurement.");
    }
    const price = amount(body.price, "Selling price");
    const purchaseCost = body.purchaseCost === undefined ||
      body.purchaseCost === null ||
      (typeof body.purchaseCost === "string" && !body.purchaseCost.trim())
      ? undefined
      : amount(body.purchaseCost, "Purchase cost", true);
    const description = text(body.description, "Product description", 5000);
    const short = text(body.short, "Short description", 500);
    const deliveryNote = text(body.deliveryNote, "Delivery note", 1000);

    if (body.hasBarcode !== true && body.hasBarcode !== false) {
      throw new ProductInputError("Choose whether the product already has a barcode.");
    }

    const images = body.images === undefined ? [] : body.images;
    if (!Array.isArray(images) || images.length > 8) {
      throw new ProductInputError("Upload up to eight product photos.");
    }
    const imagePaths = images.length ? Array.from(new Set(images.map(safeImage))) : [PLACEHOLDER];

    const products = await getProducts();
    const usedCodes = existingBarcodes(products);
    const barcode = body.hasBarcode
      ? claimBarcode(code128Text(body.barcode), usedCodes)
      : newBarcode(usedCodes);

    const rawVariants = body.variants === undefined ? [] : body.variants;
    if (!Array.isArray(rawVariants) || rawVariants.length > 40) {
      throw new ProductInputError("Use up to 40 options for a variable product.");
    }
    if (productType === "standard" && rawVariants.length) {
      throw new ProductInputError("Standard products cannot have variants.");
    }
    if (productType === "variable" && !rawVariants.length) {
      throw new ProductInputError("Add at least one option to a variable product.");
    }

    const id = `p-${randomUUID().replace(/-/g, "").slice(0, 20)}`;
    const combinations = new Set<string>();
    const variants: ProductVariant[] = rawVariants.map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new ProductInputError(`Option ${index + 1} is invalid.`);
      }
      const raw = entry as Record<string, unknown>;
      const { legacy, size, color, attributes } = readOptionAttributes(raw, index + 1);
      const key = attributes.map((attribute) =>
        `${attribute.name.toLowerCase()}=${attribute.value.toLowerCase()}`
      ).sort().join("|");
      if (combinations.has(key)) {
        throw new ProductInputError(`Option ${index + 1} repeats another option's attributes.`);
      }
      combinations.add(key);
      const optionName = legacy
        ? [size, color].filter(Boolean).join(" / ")
        : attributes.map(({ name, value }) => `${name}: ${value}`).join(" · ");
      if (optionName.length > 120) {
        throw new ProductInputError(`Option ${index + 1} has too much text. Shorten its attribute values.`);
      }
      const variantBarcode = body.hasBarcode && raw.barcode
        ? claimBarcode(code128Text(raw.barcode), usedCodes)
        : newBarcode(usedCodes);
      const variantPrice = raw.price === "" || raw.price === undefined
        ? price : amount(raw.price, `Option ${index + 1} selling price`);
      return {
        id: `${id}-variant-${index + 1}`,
        name: optionName,
        size: legacy && size ? size : undefined,
        color: legacy && color ? color : undefined,
        price: variantPrice,
        stock: quantity(raw.stock, `Option ${index + 1} stock`),
        image: raw.image ? safeImage(raw.image) : imagePaths[0],
        barcode: variantBarcode,
      };
    });

    const stock = productType === "variable"
      ? variants.reduce((total, variant) => total + variant.stock, 0)
      : quantity(body.stock, "Total stock");
    if (!Number.isSafeInteger(stock)) {
      throw new ProductInputError("Total stock is too large.");
    }

    const baseSlug = slugify(name);
    let slug = baseSlug;
    let suffix = 2;
    const slugs = new Set(products.map((product) => product.slug));
    while (slugs.has(slug)) slug = `${baseSlug}-${suffix++}`;

    const product: Product = {
      id, slug, name, category, productType,
      price, stock, unit, barcode, images: imagePaths,
      lowStockThreshold: parseLowStockThreshold(body.lowStockThreshold, "Low-stock threshold"),
      short, description, variants,
      featured: body.featured === true,
      bestseller: body.bestseller === true,
      deliveryNote: [DELIVERY_TIMES, deliveryNote].filter(Boolean).join(" "),
    };

    // Purchase cost is private and optional. Save it separately only when provided.
    // Clean up that cost if inserting the new product fails.
    try {
      if (purchaseCost !== undefined) await saveProductCost(id, purchaseCost);
      const db = await getDb();
      await db.collection(COLLECTIONS.PRODUCTS).insertOne({
        ...product,
        sortOrder: -Date.now(),
      });
    } catch (error) {
      if (purchaseCost !== undefined) {
        await deleteProductCost(id).catch((cleanupError) =>
          console.error("[product cost cleanup]", cleanupError)
        );
      }
      throw error;
    }

    revalidatePath("/");
    revalidatePath("/shop");
    revalidatePath(`/shop/${category}`);
    revalidatePath(`/product/${slug}`);
    revalidatePath("/admin/products");
    revalidatePath("/admin/inventory");
    revalidatePath("/sitemap.xml");
    return NextResponse.json({ product }, { status: 201 });
  } catch (error) {
    if (error instanceof ProductInputError || error instanceof BarcodeError) {
      return NextResponse.json({ error: error.message }, { status: error instanceof BarcodeError && error.message.includes("already assigned") ? 409 : 400 });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Send valid product details." }, { status: 400 });
    }
    console.error("[new product]", error);
    return NextResponse.json({ error: "Could not save product. Try again." }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  if (!await isAdminAuthed()) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const input: unknown = await req.json();
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new ProductInputError("Send valid product details.");
    }
    const body = input as Record<string, unknown>;
    const id = text(body.id, "Product ID", 100, true);
    const productType = body.productType;
    if (productType !== "standard" && productType !== "variable") {
      throw new ProductInputError("Select Standard or Variable product.");
    }
    const name = text(body.name, "Product name", 200, true);
    const category = text(body.category, "Category", 80, true);
    const categories = await getAdminCategories();
    if (!categories.some((item) => item.slug === category)) {
      throw new ProductInputError("Choose a category from the list.");
    }
    const unit = body.unit;
    if (!isProductUnit(unit)) throw new ProductInputError("Choose a valid unit of measurement.");
    const price = amount(body.price, "Selling price");
    const purchaseCost = body.purchaseCost === null
      ? null
      : body.purchaseCost === undefined || (typeof body.purchaseCost === "string" && !body.purchaseCost.trim())
        ? undefined
        : amount(body.purchaseCost, "Purchase cost", true);
    const description = text(body.description, "Product description", 5000);
    const short = text(body.short, "Short description", 500);
    const deliveryNote = text(body.deliveryNote, "Delivery note", 1000);
    if (body.hasBarcode !== true && body.hasBarcode !== false) {
      throw new ProductInputError("Choose whether the product already has a barcode.");
    }

    const products = await getProducts();
    const current = products.find((product) => product.id === id);
    if (!current) return NextResponse.json({ error: "Product not found." }, { status: 404 });
    const usedCodes = existingBarcodes(products);
    if (current.barcode) usedCodes.delete(current.barcode);
    for (const variant of current.variants || []) {
      if (variant.barcode) usedCodes.delete(variant.barcode);
    }

    const barcode = body.hasBarcode
      ? body.barcode && String(body.barcode).trim()
        ? claimBarcode(code128Text(body.barcode), usedCodes)
        : current.barcode || newBarcode(usedCodes)
      : newBarcode(usedCodes);

    const rawImages = body.images;
    if (rawImages !== undefined && (!Array.isArray(rawImages) || rawImages.length > 8)) {
      throw new ProductInputError("Use up to eight product photos.");
    }
    const imagePaths = Array.isArray(rawImages)
      ? Array.from(new Set(rawImages.map(safeImage)))
      : current.images || [PLACEHOLDER];
    const images = imagePaths.length ? imagePaths : [PLACEHOLDER];

    const rawVariants = body.variants === undefined ? [] : body.variants;
    if (!Array.isArray(rawVariants) || rawVariants.length > 40) {
      throw new ProductInputError("Use up to 40 options for a variable product.");
    }
    if (productType === "standard" && rawVariants.length) {
      throw new ProductInputError("Standard products cannot have variants.");
    }
    if (productType === "variable" && !rawVariants.length) {
      throw new ProductInputError("Add at least one option to a variable product.");
    }

    const currentVariants = current.variants || [];
    const previousVariants = new Map(currentVariants.map((variant) => [variant.id, variant]));
    const combinations = new Set<string>();
    const variants: ProductVariant[] = rawVariants.map((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new ProductInputError(`Option ${index + 1} is invalid.`);
      }
      const raw = entry as Record<string, unknown>;
      const prior = typeof raw.id === "string" ? previousVariants.get(raw.id) : undefined;
      const { legacy, size, color, attributes } = readOptionAttributes(raw, index + 1);
      const key = attributes.map((attribute) =>
        `${attribute.name.toLowerCase()}=${attribute.value.toLowerCase()}`
      ).sort().join("|");
      if (combinations.has(key)) {
        throw new ProductInputError(`Option ${index + 1} repeats another option's attributes.`);
      }
      combinations.add(key);
      const optionName = legacy
        ? [size, color].filter(Boolean).join(" / ")
        : attributes.map(({ name, value }) => `${name}: ${value}`).join(" · ");
      if (optionName.length > 120) {
        throw new ProductInputError(`Option ${index + 1} has too much text. Shorten its attribute values.`);
      }
      const rawBarcode = body.hasBarcode && raw.barcode ? code128Text(raw.barcode) : "";
      const variantBarcode = rawBarcode
        ? claimBarcode(rawBarcode, usedCodes)
        : body.hasBarcode && prior?.barcode
          ? claimBarcode(prior.barcode, usedCodes)
          : newBarcode(usedCodes);
      const variantPrice = raw.price === "" || raw.price === undefined
        ? price : amount(raw.price, `Option ${index + 1} selling price`);
      const optionImage = raw.image !== undefined
        ? raw.image ? safeImage(raw.image) : images[0]
        : prior?.image || images[0];
      return {
        id: prior?.id || `${current.id}-variant-${randomUUID().replace(/-/g, "").slice(0, 12)}`,
        name: optionName,
        size: legacy && size ? size : undefined,
        color: legacy && color ? color : undefined,
        price: variantPrice,
        stock: quantity(raw.stock, `Option ${index + 1} stock`),
        image: optionImage,
        barcode: variantBarcode,
      };
    });

    const stock = productType === "variable"
      ? variants.reduce((total, variant) => total + variant.stock, 0)
      : quantity(body.stock, "Total stock");
    if (!Number.isSafeInteger(stock)) throw new ProductInputError("Total stock is too large.");

    const updated: Product = {
      ...current,
      name,
      category,
      productType,
      price,
      stock,
      unit,
      barcode,
      images,
      short,
      description,
      deliveryNote: [DELIVERY_TIMES, deliveryNote].filter(Boolean).join(" "),
      featured: body.featured === true,
      bestseller: body.bestseller === true,
      variants,
    };
    const db = await getDb();
    const result = await db.collection(COLLECTIONS.PRODUCTS).updateOne(
      { id: current.id },
      { $set: updated }
    );
    if (!result.matchedCount) {
      return NextResponse.json({ error: "Product changed while saving. Refresh and try again." }, { status: 409 });
    }
    if (purchaseCost === null) await deleteProductCost(id);
    else if (purchaseCost !== undefined) await saveProductCost(id, purchaseCost);

    revalidatePath("/");
    revalidatePath("/shop");
    revalidatePath(`/shop/${current.category}`);
    revalidatePath(`/shop/${updated.category}`);
    revalidatePath(`/product/${current.slug}`);
    revalidatePath("/admin/products");
    revalidatePath("/admin/inventory");
    revalidatePath("/sitemap.xml");
    return NextResponse.json({ product: updated });
  } catch (error) {
    if (error instanceof ProductInputError || error instanceof BarcodeError) {
      return NextResponse.json(
        { error: error.message },
        { status: error instanceof BarcodeError && error.message.includes("already assigned") ? 409 : 400 }
      );
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Send valid product details." }, { status: 400 });
    }
    console.error("[edit product]", error);
    return NextResponse.json({ error: "Could not save product changes. Try again." }, { status: 500 });
  }
}