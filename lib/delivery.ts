import type {
  Fulfilment,
  StoreSettings,
  Zone,
} from "./types";

export const DELIVERY_FEES: Record<string, number> = {
  Surulere: 5000,
  Ikeja: 5000,
  Ogba: 5000,
  Isolo: 5000,
  Ikotun: 5000,
  Igando: 5000,
  Command: 4000,
  "Iyana Ipaja": 4000,
  Dopemu: 4000,
  "Abule-Egba": 5000,
  Yaba: 4000,
  Ikorodu: 5000,
  Ketu: 4000,
  Gbagada: 3500,
  Alakuko: 5000,
  Egbeda: 5000,
  Idimu: 5000,
  Agege: 5000,
  Ayobo: 7000,
  Shomolu: 4000,
  Ikosi: 4000,
  Ago: 5000,
  VGC: 8000,
  Ikoyi: 6000,
  VI: 6000,
  Lekki: 6000,
  Chevron: 7000,
  "Orchid Road": 7000,
  Ajah: 8000,
  Sangotedo: 8000,
  Ikate: 6000,
  Agungi: 7000,
};

export const DELIVERY_CITIES =
  Object.keys(DELIVERY_FEES);

export function zoneFromState(state: string): Zone {
  return state === "Lagos"
    ? "lagos"
    : "outside";
}

export function quoteDelivery(options: {
  settings: StoreSettings;
  fulfilment: Fulfilment;
  zone: Zone;
  subtotal: number;
  city?: string;
}) {
  const {
    settings,
    fulfilment,
    zone,
    subtotal,
    city,
  } = options;

  if (fulfilment === "pickup") {
    const configuredPercent = Math.max(0, Number(settings.pickupDiscountPercent) || 0);
    const minPercent = Math.max(0, Number(settings.pickupDiscountMin) || 0);
    const maxPercent = Math.max(minPercent, Number(settings.pickupDiscountMax) || configuredPercent);
    const pickupDiscountPercent = Math.min(maxPercent, Math.max(minPercent, configuredPercent));
    const pickupDiscount = Math.min(subtotal, Math.round(subtotal * pickupDiscountPercent / 100));
    return {
      deliveryFee: 0,
      pickupDiscount,
      pickupDiscountPercent,
      freeDelivery: false,
      total: Math.max(0, subtotal - pickupDiscount),
    };
  }

  const threshold = zone === "lagos"
    ? Math.max(0, Number(settings.lagosFreeThreshold) || 0)
    : Math.max(0, Number(settings.outsideFreeThreshold) || 0);
  const freeDelivery = threshold > 0 && subtotal >= threshold;
  const configuredFee = zone === "lagos" ? settings.lagosDeliveryFee : settings.outsideDeliveryFee;
  const deliveryFee = freeDelivery ? 0 : Math.max(0, Number(configuredFee) || 0);
  // The city remains validated by the existing checkout form; the configured
  // zone fee is the single source of truth for the amount charged.
  void city;

  return {
    deliveryFee,
    pickupDiscount: 0,
    pickupDiscountPercent: 0,
    freeDelivery,
    total: Math.max(0, subtotal + deliveryFee),
  };
}
