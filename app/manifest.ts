import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/admin/pos",
    name: "Fluffy’n’Yummy Mall POS",
    short_name: "Fluffy POS",
    description: "Cashier point of sale for Fluffy’n’Yummy Mall.",
    start_url: "/admin/pos",
    scope: "/",
    display: "standalone",
    orientation: "any",
    background_color: "#fff9f2",
    theme_color: "#ff8200",
    icons: [{ src: "/icon.png", sizes: "any", type: "image/png", purpose: "any" }],
    categories: ["business", "shopping"],
  };
}
