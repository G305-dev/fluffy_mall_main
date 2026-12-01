/*
 * Payment configuration helpers.
 *
 * Demo mode exists so the storefront can be explored without Paystack keys.
 * It must never be active in production, and never while a real key is set,
 * because it would allow orders to appear payable without a payment provider.
 */

export function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

export function isDemoModeEnabled(): boolean {
  return (
    process.env.PAYSTACK_DEMO_MODE === "1" &&
    !process.env.PAYSTACK_SECRET_KEY?.trim() &&
    !isProduction()
  );
}

export function paystackConfigured(): boolean {
  return Boolean(process.env.PAYSTACK_SECRET_KEY?.trim());
}
