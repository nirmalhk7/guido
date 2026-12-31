import { useState, type ReactNode } from "react";
import { usesBayAreaTime } from "@/lib/rental-time";

const field = "min-h-11 w-full min-w-0 rounded-md border bg-card px-3 py-2 text-[16px] text-foreground";
export const rentalDisclosure = "min-h-11 cursor-pointer py-2.5 font-medium text-primary underline-offset-4 hover:underline";

function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block min-w-0 space-y-1 text-[14px] font-medium"><span>{label}</span>{children}</label>;
}

export function RentalSearchFields() {
  const [pickupArea, setPickupArea] = useState("");
  const [returnArea, setReturnArea] = useState("");
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <RentalLegFields leg="pickup" area={pickupArea} onAreaChange={setPickupArea} />
        <RentalLegFields leg="return" area={returnArea} fallbackArea={pickupArea} onAreaChange={setReturnArea} />
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Rank by">
          <select className={field} name="priority">
            <option value="total_cost">Lowest estimated trip cost</option>
            <option value="pickup_access">Shortest pickup access</option>
            <option value="return_access">Shortest return access</option>
          </select>
        </Field>
        <label className="flex min-h-11 items-center gap-2 self-end text-[15px]"><input type="checkbox" name="oneWay" defaultChecked /> Allow return to a different branch</label>
      </div>
      <details className="border-t text-[15px]">
        <summary className={rentalDisclosure}>Vehicle and branch preferences</summary>
        <div className="mt-3 grid gap-3 min-[380px]:grid-cols-2 sm:grid-cols-3">
          <Field label="Car class"><input name="carClass" className={field} placeholder="Any" pattern="[a-zA-Z0-9][a-zA-Z0-9_\-]{0,63}" /></Field>
          <Field label="Driver age"><input name="age" className={field} type="number" min={16} max={110} defaultValue={30} required /></Field>
          <Field label="Drivers"><input name="drivers" className={field} type="number" min={1} max={10} defaultValue={1} required /></Field>
          <Field label="Minimum seats"><input name="minSeats" className={field} type="number" min={1} max={20} placeholder="Any" /></Field>
          {(["pickup", "return"] as const).map((leg) => (
            <Field key={leg} label={leg === "pickup" ? "Pickup branch type" : "Return branch type"}>
              <select className={field} name={`${leg}Kind`}>
                <option value="">Any</option><option value="airport">Airport</option><option value="non_airport">Neighborhood</option>
              </select>
            </Field>
          ))}
          <Field label="Budget (USD)"><input name="budget" className={field} type="number" min={0} max={1000000} step="0.01" placeholder="Any" /></Field>
          <Field label="Pickup origin latitude"><input name="latitude" className={field} type="number" min={-90} max={90} step="any" placeholder="Optional" /></Field>
          <Field label="Pickup origin longitude"><input name="longitude" className={field} type="number" min={-180} max={180} step="any" placeholder="Optional" /></Field>
        </div>
        <p className="mt-2 text-[13px] text-muted-foreground">Guido uses coordinates to measure straight-line distance. Suppliers receive the city or area and rental details.</p>
      </details>
    </>
  );
}

interface RentalLegFieldsProps {
  leg: "pickup" | "return";
  area: string;
  fallbackArea?: string;
  onAreaChange: (area: string) => void;
}

function RentalLegFields({ leg, area, fallbackArea = "", onAreaChange }: RentalLegFieldsProps) {
  const isPickup = leg === "pickup";
  const label = isPickup ? "Pickup" : "Return";
  const inPacific = usesBayAreaTime(area.trim() || fallbackArea);
  return (
    <fieldset className="@container min-w-0 rounded-lg border px-3 pb-3 sm:px-4">
      <legend className="px-1 text-[16px] font-semibold">{label}</legend>
      <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] items-end gap-x-2 gap-y-3 @min-[325px]:grid-cols-[minmax(0,1fr)_5.5rem]">
        <div className="col-span-2">
          <Field label={label + " city or area"}>
            <input
              className={field}
              name={isPickup ? "origin" : "destination"}
              required={isPickup}
              maxLength={160}
              placeholder={isPickup ? "City or area" : "Same as pickup if blank"}
              value={area}
              onChange={(event) => onAreaChange(event.target.value)}
            />
          </Field>
        </div>
        <div className="col-span-2 @min-[325px]:col-span-1">
          <Field label={label + " date and time"}>
            <input className={field} name={leg} type="datetime-local" required />
          </Field>
        </div>
        <Field label="UTC offset">
          <input className={field} name={leg + "Offset"} placeholder={inPacific ? "Auto" : "±HH:MM"}
            aria-describedby={leg + "-zone-help"} />
        </Field>
        <p id={leg + "-zone-help"} className="text-[13px] @min-[325px]:col-span-2 text-muted-foreground">
          {inPacific ? "Pacific time (Bay Area), adjusted for daylight saving."
            : "For other areas, enter the local UTC offset on that date, or Z for UTC."}
        </p>
      </div>
    </fieldset>
  );
}
