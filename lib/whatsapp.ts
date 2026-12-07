import { CartItem, Order } from "./types";
import { naira, waLink } from "./format";

export const PRIMARY_WA = "08133630563";

export const WA_LINES = [
  "08133630563",
  "08147081420",
  "09167013447",
];

export function productWhatsAppText(
  name: string,
  price: number,
  variant?: string
) {
  const variantText = variant
    ? ` (${variant})`
    : "";

  return `Hello Fluffy'n'Yummy Mall! I want to order:\n\n• ${name}${variantText} — ${naira(price)}\n\nFrom fluffynyummystore.com`;
}

export function cartWhatsAppText(
  items: CartItem[],
  extra?: string
) {
  const lines = items.map(
    (item) =>
      `• ${item.name}${
        item.variantName
          ? ` (${item.variantName})`
          : ""
      } x${item.qty} — ${naira(
        item.unitPrice * item.qty
      )}`
  );

  const subtotal = items.reduce(
    (sum, item) =>
      sum + item.unitPrice * item.qty,
    0
  );

  return `Hello Fluffy'n'Yummy Mall! I'd like to order:\n\n${lines.join(
    "\n"
  )}\n\nSubtotal: ${naira(subtotal)}${
    extra ? `\n${extra}` : ""
  }\n\nFrom fluffynyummystore.com`;
}

export function orderWhatsAppText(order: Order) {
  const lines = order.items.map(
    (item) =>
      `• ${item.name}${
        item.variantName
          ? ` (${item.variantName})`
          : ""
      } x${item.qty} — ${naira(
        item.unitPrice * item.qty
      )}`
  );

  const fulfilment =
    order.fulfilment === "pickup"
      ? "Pickup at 30A Oseni Street, Anthony Village"
      : `Delivery — ${order.customer.state}${
          order.customer.address
            ? `\nAddress: ${order.customer.address}`
            : ""
        }`;

  return `Hello Fluffy'n'Yummy Mall! New / existing order ${order.id}

${lines.join("\n")}

Subtotal: ${naira(order.subtotal)}
${
  order.pickupDiscount
    ? `Pickup discount: -${naira(
        order.pickupDiscount
      )}\n`
    : ""
}Delivery: ${naira(order.deliveryFee)}
Total: ${naira(order.total)}
Payment: ${
  /*
   * The label follows the method recorded on the order. It used to say
   * "Paystack" for every order, which mislabelled a bank transfer — the same
   * kind of mistake this round is fixing between source and payment.
   */
  order.payment.method === "paystack" ? "Paystack" : "Bank transfer"
} (${order.payment.status})
${fulfilment}

Name: ${order.customer.name}
Phone: ${order.customer.phone}`;
}

export function orderWaHref(
  order: Order,
  phone = PRIMARY_WA
) {
  return waLink(phone, orderWhatsAppText(order));
}