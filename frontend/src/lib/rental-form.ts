import { rentalLocalTime } from "./rental-time";

export function readRentalForm(inputs: FormData) {
  const get = (name: string) => String(inputs.get(name) ?? "").trim();
  const origin = get("origin");
  const destination = get("destination");
  const latitude = get("latitude");
  const longitude = get("longitude");
  if (Boolean(latitude) !== Boolean(longitude)) {
    return { error: "Enter both latitude and longitude to compare distance from your pickup origin." };
  }
  const pickupAt = rentalLocalTime(get("pickup"), origin, get("pickupOffset"));
  const returnAt = rentalLocalTime(get("return"), destination || origin, get("returnOffset"));
  if ("error" in pickupAt) return { error: `Pickup: ${pickupAt.error}` };
  if ("error" in returnAt) return { error: `Return: ${returnAt.error}` };
  if (Date.parse(returnAt.date) <= Date.parse(pickupAt.date)) return { error: "Return must be after pickup." };
  const trip = {
    origin: {
      area: origin,
      coordinates: latitude && longitude ? { latitude: Number(latitude), longitude: Number(longitude) } : undefined,
    },
    destination: destination ? { area: destination } : undefined,
    pickupAt: pickupAt.date,
    returnAt: returnAt.date,
    preferences: rentalPreferences(inputs, get),
  };
  return { trip, route: `${origin} → ${destination || origin}` };
}

function rentalPreferences(inputs: FormData, get: (name: string) => string) {
  const maxTotal = get("budget");
  const minSeats = get("minSeats");
  return {
    priority: get("priority"),
    oneWay: inputs.has("oneWay"),
    carClass: get("carClass") || undefined,
    minSeats: minSeats ? Number(minSeats) : undefined,
    driverAge: Number(get("age")),
    drivers: Number(get("drivers")),
    pickupKind: get("pickupKind") || undefined,
    returnKind: get("returnKind") || undefined,
    maxTotalCents: maxTotal ? Math.round(Number(maxTotal) * 100) : undefined,
  };
}
