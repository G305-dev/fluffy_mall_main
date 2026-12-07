/*
 * Which payment methods the store accepts, in one place.
 *
 * The physical store is cashless: a sale is settled by bank transfer or by
 * card on the POS terminal, and nothing else. Both the API routes and the
 * screens read from this module so the rule cannot drift apart between them.
 *
 * There is a second rule that matters just as much: a payment is either
 * verified by a payment processor or confirmed by a member of staff who saw
 * the money arrive. The two are never presented as the same thing.
 */

/** The payment methods a NEW in-store sale may use. */
export const INSTORE_PAYMENT_METHODS = ["bank", "card"] as const;

export type InstorePaymentMethod = (typeof INSTORE_PAYMENT_METHODS)[number];

/**
 * Historical values that may still be read off an old order.
 *
 * `cash` appears here and only here: it was accepted before the store went
 * cashless. Historical orders keep their real value so old reports are still
 * correct, and nothing new may be written with it.
 */
export const READABLE_PAYMENT_METHODS = ["paystack", "bank", "card", "cash"] as const;

export function isInstorePaymentMethod(value: unknown): value is InstorePaymentMethod {
  return (
    typeof value === "string" &&
    (INSTORE_PAYMENT_METHODS as readonly string[]).includes(value)
  );
}

/** Human label for any method, including values only seen on old orders. */
/**
 * The method an order should be reported under.
 *
 * `payment.method` is written when the sale settles, so it is the right source
 * for anything created from now on. Orders settled by hand *before* that was
 * fixed kept whatever method they were entered with, while the confirmation
 * recorded what was actually paid. For those the confirmation is the truth, so
 * it wins when the two disagree.
 *
 * Nothing is rewritten on disk — this is a read-time view over stored records.
 */
export function effectivePaymentMethod(order: {
  payment?: {
    method?: string | null;
    confirmation?: { method?: string | null } | null;
  } | null;
}): string {
  const confirmed = order.payment?.confirmation?.method;
  if (typeof confirmed === "string" && confirmed) return confirmed;
  return String(order.payment?.method || "");
}

/**
 * The reference to show a customer or staff member for an order.
 *
 * Same reasoning as `effectivePaymentMethod`: orders settled before the fix
 * carry an internal settlement key in `payment.reference` while the real
 * transfer or terminal reference sits in the confirmation. Showing a
 * `staff-…` key on an invoice tells nobody anything. The confirmation wins
 * when the stored reference is one of those internal keys.
 */
export function displayPaymentReference(order: {
  payment?: {
    reference?: string | null;
    confirmation?: { reference?: string | null } | null;
  } | null;
}): string {
  const stored = String(order.payment?.reference || "");
  const confirmed = String(order.payment?.confirmation?.reference || "").trim();
  if (stored.startsWith("staff-") && confirmed) return confirmed;
  return stored;
}

export function paymentMethodLabel(method: string | undefined | null): string {
  switch (method) {
    case "bank":
      return "Bank transfer";
    case "card":
      return "Card / POS";
    case "paystack":
      return "Paystack";
    case "cash":
      /*
       * Only reachable for historical orders. The extra words stop a reader
       * mistaking an old cash sale for something the till still allows.
       */
      return "Cash (historical)";
    default:
      return method ? method : "Not recorded";
  }
}

/**
 * How a manually confirmed payment is described, so it is never confused with
 * a payment a processor actually verified.
 */
export function confirmationLabel(method: string | undefined | null): string {
  return `Confirmed by staff — ${paymentMethodLabel(method)}`;
}

/* ---------------------------------------------------------------- *
 * Transaction references
 * ---------------------------------------------------------------- */

/**
 * The shortest reference worth accepting.
 *
 * A real bank narration or terminal approval code is far longer than this; the
 * floor exists to stop "1", "-" or "x" being typed to get past the field. It is
 * deliberately low enough that no legitimate reference is ever refused.
 */
export const MIN_PAYMENT_REFERENCE_LENGTH = 6;

export const MAX_PAYMENT_REFERENCE_LENGTH = 120;

/** Values that mean "I did not want to fill this in". */
const PLACEHOLDER_REFERENCES = new Set([
  "n/a",
  "na",
  "none",
  "nil",
  "null",
  "tbd",
  "test",
  "testing",
  "no reference",
  "noref",
  "0",
  "000",
  "123",
  "1234",
  "12345",
  "123456",
  "abcdef",
  "asdf",
  "xxxx",
]);

export type ReferenceCheck = { ok: true; reference: string } | { ok: false; error: string };

/**
 * Check a transaction reference.
 *
 * Accepts letters, digits and the punctuation a bank or terminal actually
 * prints (spaces, dashes, slashes, dots, colons, hashes). Refuses anything of
 * the wrong shape, and refuses obvious placeholders so a sale cannot be closed
 * out with nothing recorded.
 */
export function validatePaymentReference(
  value: unknown,
  options: { label?: string } = {}
): ReferenceCheck {
  const label = options.label || "transaction reference";
  if (typeof value !== "string") {
    return { ok: false, error: `Enter the ${label}.` };
  }
  const reference = value.trim().replace(/\s+/g, " ");

  if (reference.length < MIN_PAYMENT_REFERENCE_LENGTH) {
    return {
      ok: false,
      error: `The ${label} is too short. Copy it exactly as the bank or terminal shows it.`,
    };
  }
  if (reference.length > MAX_PAYMENT_REFERENCE_LENGTH) {
    return { ok: false, error: `The ${label} is too long (${MAX_PAYMENT_REFERENCE_LENGTH} characters at most).` };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9 .\-/:+#]*$/.test(reference)) {
    return {
      ok: false,
      error: `The ${label} may only contain letters, numbers, spaces and - . / : + #`,
    };
  }
  if (PLACEHOLDER_REFERENCES.has(reference.toLowerCase())) {
    return { ok: false, error: `Enter the real ${label}, not a placeholder.` };
  }
  /* A single repeated character is not a reference. */
  if (/^(.)\1+$/.test(reference.replace(/ /g, ""))) {
    return { ok: false, error: `Enter the real ${label}, not a placeholder.` };
  }
  return { ok: true, reference };
}

/* ---------------------------------------------------------------- *
 * Money — integer kobo only
 * ---------------------------------------------------------------- */

/**
 * Convert a stored catalogue price to integer kobo.
 *
 * This is the twin of `nairaToMinor`, and the difference matters.
 *
 * `nairaToMinor` reads a figure a person typed, so it is strict: `2.675` is
 * refused, because nobody types three decimal places of naira and the right
 * thing to do with a typo is to say so.
 *
 * A catalogue price is different. It is a number already on file, and the job
 * is to read it as the nearest whole kobo — not to reject it and leave a sale
 * that cannot be priced. `Math.round(price * 100)` is exact for every price
 * with two or fewer decimal places (checked across the whole range a shop
 * uses), and rounds sensibly for anything stored with more.
 *
 * Returns `null` only for a value that cannot be money at all: negative,
 * not finite, or not a number.
 */
export function priceToMinor(value: unknown): number | null {
  if (typeof value === "string" && !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const amount = typeof value === "string" ? Number(value.trim()) : value;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) return null;

  /*
   * Rounding is done on the decimal digits, not with `amount * 100`.
   *
   * Multiplication reintroduces the very problem this function exists to
   * avoid: 8.165 × 100 is 816.4999999999999 in floating point, which rounds
   * down to 816 kobo when the answer is 816.5 and belongs at 817. Reading the
   * digits and rounding them as integers sidesteps it entirely — and for the
   * ordinary case of two decimal places or fewer, the digits are copied
   * straight across with no rounding at all.
   */
  const digits = decimalDigits(amount);
  if (digits === null) {
    /* Exponent form, e.g. 1e21 — outside the range a shop price can reach. */
    const fallback = Math.round(amount * 100);
    return Number.isSafeInteger(fallback) ? fallback : null;
  }
  const minor = digits;
  return Number.isSafeInteger(minor) ? minor : null;
}

/**
 * Convert a naira amount to integer kobo by reading its decimal digits.
 *
 * `8.165` becomes `817`: the fraction is rounded half-up at the second decimal
 * place using whole-number arithmetic. `10500.5` becomes `1050050` with no
 * rounding at all. Returns `null` if the number's string form is not a plain
 * decimal (exponent notation), which for a price means it is out of range.
 */
function decimalDigits(amount: number): number | null {
  const text = String(amount);
  const match = /^(\d+)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const whole = match[1];
  const fraction = match[2] ?? "";

  const koboDigits = (fraction + "00").slice(0, 2);
  let minor = Number(whole) * 100 + Number(koboDigits);
  if (!Number.isSafeInteger(minor)) return null;

  /* Round half-up on the third decimal digit, if there is one. */
  const third = fraction.length > 2 ? Number(fraction[2]) : 0;
  if (third >= 5) minor += 1;
  return minor;
}

/**
 * Total a set of order lines in integer kobo.
 *
 * Multiplying in kobo rather than in naira is the whole point: a line of
 * 3 × ₦3,333.33 is 999,999 kobo exactly, where the naira multiplication is
 * only approximately 9,999.99 and drifts once several such lines are added
 * together. Two decimal values multiplied repeatedly is exactly how a till
 * ends up one kobo away from its own invoice.
 *
 * A price that cannot be read as money is an error, not a zero — silently
 * dropping a line would under-price the order.
 */
export function sumLinesMinor(
  lines: Array<{ unitPrice: unknown; qty: unknown }>
): { ok: true; subtotalMinor: number; unitPricesMinor: number[] } | { ok: false; error: string } {
  let subtotalMinor = 0;
  const unitPricesMinor: number[] = [];
  for (const line of lines) {
    const unitMinor = priceToMinor(line.unitPrice);
    if (unitMinor === null || nairaToMinor(minorToNaira(unitMinor)) !== unitMinor) {
      return { ok: false, error: "A product price could not be read. Check the catalogue and try again." };
    }
    const qty = typeof line.qty === "number" ? line.qty : typeof line.qty === "string" && /^\d+$/.test(line.qty.trim()) ? Number(line.qty) : NaN;
    if (!Number.isSafeInteger(qty) || qty <= 0) {
      return { ok: false, error: "Each quantity must be a whole number of at least 1." };
    }
    const lineMinor = unitMinor * qty;
    if (!Number.isSafeInteger(lineMinor)) {
      return { ok: false, error: "A product quantity is too large to total." };
    }
    unitPricesMinor.push(unitMinor);
    subtotalMinor += lineMinor;
    if (!Number.isSafeInteger(subtotalMinor)) {
      return { ok: false, error: "The order total is too large." };
    }
  }
  // The existing order schema stores naira as a number. Refuse the rare
  // out-of-range total which cannot round-trip through that representation.
  if (nairaToMinor(minorToNaira(subtotalMinor)) !== subtotalMinor) {
    return { ok: false, error: "The order total is too large to store exactly." };
  }
  return { ok: true, subtotalMinor, unitPricesMinor };
}

/** Whole naira from integer kobo, for the parts of the app that still hold naira. */
export function minorToNaira(minor: number): number {
  return minor / 100;
}

/** Strict received amount: nonnegative decimal with at most two places. */
export function nairaToMinor(value: unknown): number | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    // Use the shortest decimal representation of the number. toFixed(10)
    // exposes binary noise on perfectly valid larger amounts (5999999.97).
    return decimalStringToMinor(String(value));
  }
  if (typeof value === "string") {
    return decimalStringToMinor(value.trim());
  }
  return null;
}

function decimalStringToMinor(raw: string): number | null {
  if (!raw) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(raw)) return null;
  const [whole, fraction = ""] = raw.split(".");
  const minor = Number(whole) * 100 + Number((fraction + "00").slice(0, 2));
  return Number.isSafeInteger(minor) ? minor : null;
}

/** Format integer kobo as naira for a message. */
/** A canonical decimal string for JSON requests; no floating-point division. */
export function minorToDecimal(minor: number): string {
  if (!Number.isSafeInteger(minor) || minor < 0) throw new RangeError("Invalid kobo amount.");
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

/** Stored legacy totals may contain float drift; round only the trusted amount. */
export function orderTotalToMinor(total: unknown): number | null {
  return typeof total === "number" ? priceToMinor(total) : nairaToMinor(total);
}

/** Price one line using the same rules as the server and display it in naira. */
export function formatLinePrice(unitPrice: unknown, qty: unknown = 1): string {
  const priced = sumLinesMinor([{ unitPrice, qty }]);
  return priced.ok ? formatMinor(priced.subtotalMinor) : "—";
}

export function formatMinor(minor: number): string {
  return new Intl.NumberFormat("en-NG", {
    style: "currency",
    currency: "NGN",
    maximumFractionDigits: 2,
  }).format(minor / 100);
}

export type ManualAmountCheck =
  | { ok: true; paidMinor: number; expectedMinor: number }
  | { ok: false; error: string; code: "malformed" | "underpaid" | "overpaid" };

/**
 * Check the amount for a manually confirmed sale.
 *
 * All three failure modes are refused, each with its own message, because the
 * person at the counter needs to know which one happened:
 *
 *   malformed   not a clean money amount at all
 *   underpaid   less than the order total
 *   overpaid    more than the order total
 *
 * Underpayment was already refused. Overpayment is refused too, deliberately:
 * an order records one amount, and taking more than it is due means the extra
 * money has no record anywhere. The cashier should take the exact amount.
 */
export function checkManualPaymentAmount(
  confirmed: unknown,
  orderTotalMajor: unknown,
  options: { label?: string } = {}
): ManualAmountCheck {
  return compareManualPaymentMinor(nairaToMinor(confirmed), orderTotalToMinor(orderTotalMajor), options);
}

export function compareManualPaymentMinor(
  paidMinor: number | null,
  expectedMinor: number | null,
  options: { label?: string } = {}
): ManualAmountCheck {
  const label = options.label || "amount received";
  if (paidMinor === null || !Number.isSafeInteger(paidMinor) || paidMinor < 0) {
    return {
      ok: false,
      code: "malformed",
      error: `Enter the ${label} as a normal money amount, for example 10500 or 10500.50.`,
    };
  }
  if (expectedMinor === null || !Number.isSafeInteger(expectedMinor) || expectedMinor < 0) {
    return {
      ok: false,
      code: "malformed",
      error: "The order total is not a valid amount, so this payment cannot be checked.",
    };
  }
  if (paidMinor < expectedMinor) {
    return {
      ok: false,
      code: "underpaid",
      error: `That is ${formatMinor(expectedMinor - paidMinor)} less than the ${formatMinor(expectedMinor)} order total. Take the full amount.`,
    };
  }
  if (paidMinor > expectedMinor) {
    return {
      ok: false,
      code: "overpaid",
      error: `That is ${formatMinor(paidMinor - expectedMinor)} more than the ${formatMinor(expectedMinor)} order total. Take the exact amount.`,
    };
  }
  return { ok: true, paidMinor, expectedMinor };
}

/** Validate a saved counter sale before reserving any cached stock. */
export function validateOfflineSalePayment(input: {
  paymentMethod: unknown;
  confirmedReceived: unknown;
  paymentReference: unknown;
  amountReceived: unknown;
  items: Array<{ expectedUnitPrice: unknown; qty: unknown }>;
}): { ok: true; amountMinor: number } | { ok: false; error: string } {
  if (!isInstorePaymentMethod(input.paymentMethod) || input.confirmedReceived !== true) {
    return { ok: false, error: "Confirm a bank or card payment first." };
  }
  const reference = validatePaymentReference(input.paymentReference);
  if (!reference.ok) return reference;
  if (!input.items.length) return { ok: false, error: "Add at least one product." };
  const priced = sumLinesMinor(input.items.map(item => ({ unitPrice: item.expectedUnitPrice, qty: item.qty })));
  if (!priced.ok) return priced;
  const amount = compareManualPaymentMinor(nairaToMinor(input.amountReceived), priced.subtotalMinor);
  if (!amount.ok) return amount;
  return { ok: true, amountMinor: amount.paidMinor };
}
