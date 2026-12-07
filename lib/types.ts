import type { ProductUnit } from "./product-units";

export type CategorySlug =
  | "pantry-storage-organiser"
  | "waste-bin"
  | "cookware"
  | "air-fryers"
  | "sieve"
  | "bath-series"
  | "laundry"
  | "hangers"
  | "blenders"
  | "vacuum-cleaner"
  | "iron"
  | "oven"
  | "electric-chopper"
  | "cutlery-utensils"
  | "cleaning-tools"
  | "dinnerware"
  | "ladders"
  | "glassware"
  | "tools"
  | "clothes-dryer"
  | "electric-kettle"
  | "rack"
  | "mats"
  | "food-warmer"
  | "trays"
  | "spoons"
  | "breakfast-makers"
  | "slow-juicer"
  | "wooden-utensils"
  | "straws"
  | "bakeware"
  | "covers"
  | "scale"
  | "dehydrator"
  | "gas-burner"
  | "chopping-board"
  | "pressure-cooker"
  | "mixer"
  | "food-processor"
  | "moulds"
  | "tables"
  | (string & {}); // Categories created in admin also have valid slugs.

export type ProductVariant = {
  id: string;
  name: string;
  size?: string;
  color?: string;
  price: number;
  stock: number;
  image: string;
  barcode?: string;
  /** Overrides the parent product's threshold for this option. */
  lowStockThreshold?: number | null;
};

export type Product = {
  id: string;
  slug: string;
  name: string;
  category: CategorySlug;
  price: number;
  compareAt?: number;
  stock: number;
  images: string[];
  short: string;
  description: string;
  variants: ProductVariant[];
  deliveryNote?: string;
  featured?: boolean;
  bestseller?: boolean;
  barcode?: string;
  productType?: "standard" | "variable";
  unit?: ProductUnit;
  /**
   * Units remaining at which the item is flagged as running low.
   * null means "explicitly cleared — use the default".
   */
  lowStockThreshold?: number | null;
};

export type CartItem = {
  productId: string;
  slug: string;
  name: string;
  image: string;
  unitPrice: number;
  qty: number;
  variantId?: string;
  variantName?: string;
};

export type Fulfilment = "delivery" | "pickup";
export type Zone = "lagos" | "outside";
/*
 * How money arrives for an order.
 *
 *   paystack  charged on the website, verified by the processor
 *   bank      bank transfer, in store or for a website order
 *   card      card on the in-store POS terminal
 *   cash      READ ONLY. Accepted before the store went cashless. No new
 *             sale may be written with it; it is kept so historical orders
 *             and old reports still read correctly.
 */
export type PayMethod = "paystack" | "bank" | "card" | "cash";
export type PaymentStatus = "pending" | "paid" | "failed";

export type OrderStatus =
  | "pending_payment"
  | "paid"
  | "processing"
  | "out_for_delivery"
  | "awaiting_pickup"
  | "completed"
  | "cancelled"
  | "refunded";

export type OrderItem = {
  productId: string;
  name: string;
  variantId?: string;
  variantName?: string;
  unitPrice: number;
  qty: number;
  image?: string;
};

export type Order = {
  id: string;
  createdAt: string;
  updatedAt: string;
  customer: {
    name: string;
    phone: string;
    email: string;
    address: string;
    state: string;
    city?: string;
    notes?: string;
  };
  items: OrderItem[];
  fulfilment: Fulfilment;
  zone: Zone;
  subtotal: number;
  discount?: number;
  discountPercent?: number;
  deliveryFee: number;
  pickupDiscount: number;
  total: number;
  status: OrderStatus;
  /*
   * Where the order came from. This is the *source* of the order, and it is
   * deliberately separate from the payment method.
   *
   *   website   placed by a signed-in customer on the storefront
   *   pos       rung up at the in-store till
   *   admin     typed in by an Admin (phone order, walk-in taken later, etc.)
   *
   * An admin order is not a POS sale and must not be counted as one: the POS
   * summary and the "Store sales" filter both key on `channel === "pos"`.
   * Orders written before `admin` existed fall back to `website`, which is
   * what the reporting code already assumed.
   */
  channel?: "website" | "pos" | "admin";
  /** Set when an order was created from the admin screen. Audit trail. */
  source?: {
    kind: "admin";
    by: string;
    at: string;
  };
  payment: {
    method: PayMethod;
    status: PaymentStatus;
    amount: number;
    reference?: string;
    paidAt?: string;
    amountMinor?: number;
    needsReview?: boolean;
    refundedAt?: string;
    refundReference?: string;
    /**
     * Set when an Admin recorded money received outside Paystack.
     * This is an audit record, not a second source of truth for `status`.
     *
     * `cash` is still in the union because orders confirmed before the store
     * went cashless carry it, and those records must keep reading correctly.
     * Nothing writes `cash` any more — the confirm-payment route and its form
     * only offer bank transfer and card/POS.
     */
    confirmation?: {
      by: string;
      at: string;
      method: "bank" | "cash" | "card";
      amountReceived: number;
      /** The same figure in integer kobo, so nothing downstream divides. */
      amountReceivedMinor?: number;
      reference: string;
      note?: string;
    };
  };
  customerNotified?: boolean;
  /** Set when a payment needs a staff decision (for example a late payment). */
  review?: {
    state?: "none" | "needs_review" | "refund_pending" | "return_pending" | "resolved";
    kind?: string;
    reason?: string;
    openedAt?: string;
    openedBy?: string;
    staffNote?: string;
    awaitingReturn?: boolean;
    returnReceived?: boolean;
    returnReceivedAt?: string;
    returnInspectedBy?: string;
    returnNote?: string;
    resolvedAt?: string;
    resolvedBy?: string;
    resolution?: string;
    resolutionNote?: string;
    restocked?: number;
    restockSkipped?: number;
  };
  /** Present on the checkout response only: when the stock hold lapses. */
  reservationExpiresAt?: string;
  holdMinutes?: number;
};

export type StoreSettings = {
  storeName: string;
  tagline: string;
  address: string;
  hours: string;
  phones: string[];
  instagram: string;
  tiktok: string;
  email: string;
  lagosDeliveryFee: number;
  outsideDeliveryFee: number;
  lagosFreeThreshold: number;
  outsideFreeThreshold: number;
  pickupDiscountPercent: number;
  pickupDiscountMin: number;
  pickupDiscountMax: number;
  bankAccounts: Array<{
    bank: string;
    number: string;
    name: string;
  }>;
  antiFraudNote: string;
  openingHours: Array<{
    day: string;
    hours: string;
  }>;
};

export type Subscriber = {
  name: string;
  email: string;
  subscribedAt: string;
  unsubscribedAt?: string;
};