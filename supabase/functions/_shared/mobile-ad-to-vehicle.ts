// Gemeinsame Umwandlung Mobile.de-Inserat → vehicles-Zeile (adopt-mobile-ads + sync-vehicles).
import type { SellerAd } from "./mobile-reconcile.ts";

export type Row = Record<string, unknown>;

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v.trim() || null;
  if (typeof v === "object" && typeof (v as { key?: string }).key === "string") return (v as { key: string }).key;
  return String(v);
}
function int(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.round(v);
  if (typeof v === "string") {
    const n = Number(v.replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? Math.round(n) : null;
  }
  return null;
}

/** Aus "MERCEDES-BENZ 220 220 SE Ponton" wird "Mercedes-Benz 220 SE Ponton". */
export function prettyTitle(ad: SellerAd): string {
  const r = ad.raw;
  const decode = (t: string) =>
    t.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  const brandRaw = String(r.make ?? "").trim();
  const brand = brandRaw
    .split(/([\s-])/)
    .map((part) => (/^[A-ZÄÖÜ]{2,}$/.test(part) ? part[0] + part.slice(1).toLowerCase() : part))
    .join("");
  const desc = decode(String(r.modelDescription ?? "").trim());
  const model = String(r.model ?? "").trim();
  const base = desc || model;
  const combined = brand && base ? `${brand} ${base}` : brand || base || decode(ad.title);
  return combined.replace(/\s+/g, " ").trim();
}

/** Bildliste eines Inserats (größte verfügbare Variante je Bild). */
export function adImageUrls(ad: SellerAd): string[] {
  const r = (ad.raw ?? {}) as Row;
  return Array.isArray(r.images)
    ? (r.images as Row[])
        .map((i) => str(i.xxxl ?? i.xxl ?? i.l ?? i.ref))
        .filter((x): x is string => !!x)
    : [];
}

export function adToVehicle(
  ad: SellerAd,
  source = "seller-api",
  opts: { accident?: boolean } = {},
): Row {
  const r = ad.raw;
  const portalCategory = (firstReg: string, category: string | null): string => {
    const cat = (category ?? "").toLowerCase();
    if (cat.includes("van") || cat.includes("truck") || cat.includes("transport")) return "commercial";
    const year = Number(firstReg.slice(0, 4));
    const age = Number.isFinite(year) && year > 1900 ? new Date().getFullYear() - year : 0;
    if (age >= 30) return "oldtimer";
    if (age >= 20) return "youngtimer";
    return "used";
  };
  const firstReg = String(r.firstRegistration ?? "");
  const price = (r.price ?? {}) as Row;
  const fromSearch = source === "search-api";
  const urlNumber = ad.detailPageUrl?.split("?")[0].match(/(\d{6,})\.html$/)?.[1] ?? null;
  return {
    mobile_de_id: fromSearch ? (urlNumber ?? ad.mobileAdId) : ad.mobileAdId,
    // Die Such-API liefert eine andere Nummer als die Verkäufer-API → nicht als Anzeigen-ID speichern.
    mobile_ad_id: fromSearch ? null : ad.mobileAdId,
    source: "adopted",
    publish_status: "published",
    published_at: new Date().toISOString(),
    title: prettyTitle(ad),
    brand: str(r.make),
    model: str(r.model),
    model_description: str(r.modelDescription),
    category: str(r.category),
    // Unfallkonto-Fahrzeuge bekommen immer die Kategorie "accident".
    vehicle_category: opts.accident ? "accident" : portalCategory(firstReg, str(r.category)),
    body_type: str(r.category),
    year: firstReg.length >= 4 ? firstReg.slice(0, 4) : null,
    mileage: int(r.mileage),
    price: int(price.consumerPriceGross ?? price.consumerValue),
    currency: "EUR",
    power: int(r.power),
    cubic_capacity: int(r.cubicCapacity),
    fuel: str(r.fuel),
    gearbox: str(r.gearbox),
    condition: str(r.condition),
    num_seats: int(r.seats),
    exterior_color: str(r.exteriorColor),
    damage_unrepaired: r.damageUnrepaired === true,
    description: typeof r.description === "string" ? r.description : null,
    detail_page_url: ad.detailPageUrl,
    image_urls: adImageUrls(ad),
    mobile_payload: r as never,
    is_sold: false,
    synced_at: new Date().toISOString(),
  };
}

