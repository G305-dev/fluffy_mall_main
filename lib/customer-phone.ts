/*
 * Customer phone validation.
 *
 * One rule, used by the POS checkout, the admin "add order" form and both of
 * their server routes — so the form and the server cannot drift apart and
 * accept different numbers.
 *
 * The shop is in Lagos and takes Nigerian numbers, but orders are also placed
 * by people abroad, so this accepts an international "+" form as well. The rule
 * is deliberately about *shape*, not about which carriers exist: predicting
 * which prefixes are live would reject valid numbers the moment a new range is
 * allocated.
 *
 * Accepted:
 *   08012345678        local, 11 digits, leading 0
 *   8012345678        local, 10 digits, mobile prefix
 *   +2348012345678    international, with +
 *   2348012345678     international, without +
 *   0801 234 5678     spaces, dashes, dots and brackets are ignored
 *
 * Rejected: anything with letters, anything too short or too long, and any
 * number that is obviously padding (all zeros, repeated single digit).
 *
 * What this does NOT do is prove the number belongs to the customer. That needs
 * an SMS check, which the shop does not have yet.
 */

/** Digits only, with a leading "+" kept if the caller wrote one. */
export function normalizeCustomerPhone(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    // Spaces, dashes, dots, brackets and a stray leading "tel:" are noise.
    .replace(/^tel:/i, "")
    .replace(/[\s\-.()\u00a0]/g, "");
}

export type PhoneCheck =
  | { ok: true; phone: string }
  | { ok: false; error: string };

const MIN_DIGITS = 10;
const MAX_DIGITS = 13; // 234 + 10 digits is the longest form the shop expects.

/**
 * Validate a customer phone number and return it in a single stored form.
 *
 * Stored form: the local 11-digit form when the number is Nigerian, otherwise
 * the international form with a leading "+". Storing one shape means the same
 * customer entered as "0801..." and "+234801..." does not look like two people.
 */
export function validateCustomerPhone(raw: unknown): PhoneCheck {
  const cleaned = normalizeCustomerPhone(raw);

  if (!cleaned) {
    return { ok: false, error: "A customer phone number is required." };
  }

  if (!/^\+?\d+$/.test(cleaned)) {
    return {
      ok: false,
      error: "Phone number can only contain digits, spaces, dashes, dots or brackets.",
    };
  }

  const hasPlus = cleaned.startsWith("+");
  const digits = cleaned.replace(/^\+/, "");

  if (digits.length < MIN_DIGITS) {
    return { ok: false, error: `Phone number is too short — it needs at least ${MIN_DIGITS} digits.` };
  }
  if (digits.length > MAX_DIGITS) {
    return { ok: false, error: `Phone number is too long — it can have at most ${MAX_DIGITS} digits.` };
  }

  // 0000000000 and 1111111111 are not phone numbers.
  if (/^(\d)\1+$/.test(digits)) {
    return { ok: false, error: "That looks like a placeholder, not a real phone number." };
  }

  /*
   * Bring Nigerian numbers into one shape. 0801..., 801... and +234801... all
   * become 0801..., so the same customer is one string, not three.
   */
  let national: string;
  if (digits.startsWith("234") && digits.length === 13) {
    national = `0${digits.slice(3)}`;
  } else if (digits.startsWith("0")) {
    national = digits;
  } else if (digits.length === 10) {
    national = `0${digits}`;
  } else {
    // A plausible international number we should not reshape.
    if (!hasPlus && digits.length !== 13) {
      return {
        ok: false,
        error: "Add the country code, for example +2348012345678.",
      };
    }
    return { ok: true, phone: `+${digits}` };
  }

  if (national.length !== 11) {
    return { ok: false, error: "A Nigerian phone number should have 11 digits, for example 08012345678." };
  }

  /*
   * Nigerian mobile numbers start 070, 080, 081, 090 and the newer 071, 091
   * ranges. Landlines exist too, so this is a soft check: it only rejects a
   * leading 0 that no Nigerian number uses.
   */
  if (!/^0[78901]/.test(national)) {
    return { ok: false, error: "That does not look like a Nigerian phone number, for example 08012345678." };
  }

  return { ok: true, phone: national };
}

/**
 * The stored form of a phone number, or the empty string.
 *
 * Used where a phone is optional (website checkout) so the same normalisation
 * applies without making the field mandatory.
 */
export function normalizeOptionalPhone(raw: unknown): string {
  const cleaned = normalizeCustomerPhone(raw);
  if (!cleaned) return "";
  const result = validateCustomerPhone(cleaned);
  return result.ok ? result.phone : cleaned;
}
