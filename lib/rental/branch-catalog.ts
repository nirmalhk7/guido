import type { Access, Branch } from "./contracts.ts";

export type CatalogBranch = Branch & { identityConflict?: true };

function disagrees<T>(earlier: T | null | undefined, later: T | null | undefined) {
  return earlier != null && later != null && earlier !== later;
}

class DirectedAccess {
  private selected?: Access;
  private known: Access = { minutes: null, costCents: null };
  conflicted = false;

  observe(next: Access | undefined) {
    if (!next) return;
    this.conflicted ||= disagrees(this.known.minutes, next.minutes)
      || disagrees(this.known.costCents, next.costCents)
      || disagrees(this.known.note, next.note);
    this.known.minutes ??= next.minutes;
    this.known.costCents ??= next.costCents;
    this.known.note ??= next.note;

    // Keep one actual observation. The known fields above only detect conflicts.
    const earlier = this.selected;
    if (earlier?.minutes != null && next.minutes === null) return;
    if (earlier?.costCents != null && next.costCents === null) return;
    if (!earlier || (earlier.minutes === null && next.minutes !== null)
      || (earlier.costCents === null && next.costCents !== null)) this.selected = next;
  }

  get value() { return this.conflicted ? undefined : this.selected; }
}

function normalized(text?: string) {
  return text?.toLowerCase().replace(/\s+/g, " ").trim();
}

function position({ coordinates }: Branch) {
  return coordinates && `${coordinates.latitude},${coordinates.longitude}`;
}

function sameStation(earlier: Branch, later: Branch) {
  return earlier.kind === later.kind
    && normalized(earlier.name) === normalized(later.name)
    && !disagrees(normalized(earlier.address), normalized(later.address))
    && !disagrees(position(earlier), position(later));
}

class BranchRecord {
  private readonly pickup = new DirectedAccess();
  private readonly dropoff = new DirectedAccess();
  private identityConflict = false;

  private branch: Branch;

  constructor(branch: Branch) {
    this.branch = branch;
    this.pickup.observe(branch.centerToPickup);
    this.dropoff.observe(branch.returnToCenter);
  }

  observe(next: Branch) {
    const earlier = this.branch;
    this.identityConflict ||= !sameStation(earlier, next);
    if (this.identityConflict) return;
    this.branch = {
      ...earlier,
      address: earlier.address ?? next.address,
      coordinates: earlier.coordinates ?? next.coordinates,
      pickupNote: earlier.pickupNote ?? next.pickupNote,
      returnNote: earlier.returnNote ?? next.returnNote,
      catalogDistanceKm: earlier.catalogDistanceKm ?? next.catalogDistanceKm,
      hours: earlier.hours ?? next.hours,
    };
    this.pickup.observe(next.centerToPickup);
    this.dropoff.observe(next.returnToCenter);
  }

  get conflicted() { return this.identityConflict || this.pickup.conflicted || this.dropoff.conflicted; }

  get value(): CatalogBranch {
    const { branch } = this;
    if (this.identityConflict) {
      return { ...branch, identityConflict: true, coordinates: undefined, catalogDistanceKm: undefined,
        centerToPickup: undefined, returnToCenter: undefined };
    }
    return { ...branch, centerToPickup: this.pickup.value, returnToCenter: this.dropoff.value };
  }
}

/** One supplier catalog for the requested area, currency and date. */
export class BranchCatalog {
  private readonly records = new Map<string, BranchRecord>();
  private conflicted = false;

  get size() { return this.records.size; }
  get branches() { return Array.from(this.records.values(), (record) => record.value); }

  addPage(branches: Branch[]) {
    const conflicts: string[] = [];
    for (const branch of branches) {
      const earlier = this.records.get(branch.id);
      if (!earlier) {
        this.records.set(branch.id, new BranchRecord(branch));
        continue;
      }
      earlier.observe(branch);
      if (earlier.conflicted) conflicts.push(branch.id);
    }
    this.conflicted ||= conflicts.length > 0;
    return conflicts;
  }

  isComplete(sourceComplete: boolean) { return sourceComplete && !this.conflicted; }
}

export function catalogAuditReason(reason: string | undefined, conflicts: string[]) {
  if (!conflicts.length) return reason;
  const notice = `Conflicting branch records left catalog access estimates unknown for ${conflicts.join(", ")}.`;
  return reason ? `${reason} ${notice}` : notice;
}
