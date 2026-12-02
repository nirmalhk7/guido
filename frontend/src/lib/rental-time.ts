const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  timeZoneName: "longOffset",
});

const pacificAreas = new Set([
  "san mateo", "san mateo ca", "san mateo california",
  "belmont ca", "belmont california",
  "sfo", "san francisco international airport", "oak", "sjc",
  "san francisco bay area", "bay area",
]);

// This is only an allowlist for the pilot, not free-text geocoding. In
// particular, a city name shared by other states (such as Belmont) is not enough.
export function usesBayAreaTime(area: string): boolean {
  return pacificAreas.has(area.toLowerCase().replace(/[,.\s]+/g, " ").trim());
}

function pacificOffset(epoch: number): string {
  const name = pacific.formatToParts(epoch).find((part) => part.type === "timeZoneName")?.value;
  return name?.replace(/^GMT/, "") ?? "";
}

type LocalTimeResult = { date: string } | { error: string };

export function rentalLocalTime(date: string, area: string, offset: string): LocalTimeResult {
  const clock = date.length === 16 ? date + ":00" : date;
  const wall = Date.parse(clock + "Z");
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(clock)
      || !Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 19) !== clock) {
    return { error: "enter a valid local date and time." };
  }
  if (offset && !/^(?!-00:00$)(?:Z|[+-](?:(?:0\d|1[0-3]):[0-5]\d|14:00))$/.test(offset)) {
    return { error: "enter Z for UTC or an offset such as -08:00." };
  }
  if (!usesBayAreaTime(area)) {
    return offset ? { date: clock + offset } : { error: "enter that location’s UTC offset for this date." };
  }
  // In the Pacific zone, probe either side of a possible clock change. An
  // offset is valid only if the resulting instant actually uses that offset.
  const candidates = [...new Set([-36, 0, 36].map((hours) => pacificOffset(wall + hours * 3_600_000)))]
    .filter((candidate) => candidate && pacificOffset(Date.parse(clock + candidate)) === candidate);
  if (!candidates.length) return { error: "this Pacific time does not exist because the clocks move forward. Pick another time." };
  if (offset) return candidates.includes(offset)
    ? { date: clock + offset } : { error: "the UTC offset does not match Pacific time on this date." };
  if (candidates.length === 1) return { date: clock + candidates[0] };
  return { error: "this Pacific time occurs twice. Enter " + candidates.sort().join(" or ") + " for the intended time." };
}
