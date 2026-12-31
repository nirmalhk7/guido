import { useEffect, useRef, useState, type FormEvent, type Ref } from "react";
import type { Comparison } from "../../../lib/rental/search";
import sampleTrip from "../../../examples/rental-trip.json";
import { Banner } from "@/components/Banner";
import { Logo } from "@/components/Logo";
import { Card, CardBody } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { dateTime, money } from "@/lib/format";
import { readRentalForm } from "@/lib/rental-form";
import { RentalSearchFields, rentalDisclosure as disclosure } from "./RentalSearchFields";

const chargeLabels = {
  base: "Base rental", taxes: "Taxes", airport: "Airport fees", oneWay: "One-way fee",
  youngDriver: "Young driver fee", additionalDriver: "Additional driver fee", otherMandatory: "Other mandatory charges",
};
const supplementalLabels = {
  rate_rules: "Rate rules", pickup_details: "Pickup counter details", return_details: "Return counter details",
};
const supplementalAmounts = {
  baseCents: "Reported base", estimateCents: "Reported estimate", mandatoryCents: "Reported mandatory charges", dropOffCents: "Reported drop-off charge",
};
const chargeInclusion = { base: "in base", total: "in estimate", not_included: "excluded", unknown: "inclusion unknown" };

const coverageLabels = {
  complete: "Quotes returned", partial: "Partial coverage", unavailable: "Unavailable", unverified: "Source unconfigured",
  no_cars: "No cars for checked combinations", no_matching_branches: "No matching branches",
};
const attemptLabels = {
  complete: "Complete", partial: "Partial", unavailable: "Unavailable", no_cars: "No cars", untried: "Untried",
};

export function RentalSearch() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ data: Comparison; route: string } | null>(null);

  const resultsHeading = useRef<HTMLHeadingElement>(null);
  const searchActions = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const focused = document.activeElement;
    if (result && (focused === document.body || searchActions.current?.contains(focused))) {
      resultsHeading.current?.focus({ preventScroll: true });
      resultsHeading.current?.scrollIntoView({ block: "start" });
    }
  }, [result]);

  async function search(trip: typeof sampleTrip | Record<string, unknown>, environment: "live" | "fixture", route: string) {
    if (pending) return;
    setPending(true);
    setError(null);
    setResult(null);
    try {
      const response = await fetch("/api/rental-search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ trip, environment }),
      });
      const body = await response.json();
      if (!response.ok) {
        const issue = body.issues?.[0];
        setError(issue ? `${body.error} ${issue.message}` : body.error ?? "The search is unavailable.");
      } else {
        setResult({ data: body, route });
      }
    } catch {
      setError("The rental search could not reach Guido’s server.");
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setResult(null);
    const input = readRentalForm(new FormData(event.currentTarget));
    if (input.error !== undefined) return setError(input.error);
    void search(input.trip, "live", input.route);
  }

  return (
    <main className="mx-auto max-w-[900px] space-y-6 px-4 pb-16 pt-6 sm:px-8 sm:pt-10">
      <header className="flex items-center justify-between gap-4">
        <Logo />
        <a className="inline-flex min-h-11 items-center text-[14px] text-primary underline-offset-4 hover:underline" href="/?demo">Audit-trail demo</a>
      </header>
      <section aria-labelledby="search-title" className="space-y-3">
        <h1 id="search-title" className="max-w-[22ch] text-balance text-[32px] font-bold leading-tight tracking-tight sm:text-[42px]">Compare rental car branches</h1>
        <p className="max-w-[60ch] text-muted-foreground">Compare airport and neighborhood pickup and return options by rental cost and travel to each branch.</p>
      </section>
      <Card>
        <CardBody>
          <form onSubmit={submit} className="space-y-5">
            <RentalSearchFields />
            <div ref={searchActions} className="flex flex-wrap gap-2">
              <Button type="submit" aria-disabled={pending} className="aria-disabled:cursor-wait aria-disabled:opacity-50"
                onClick={(event) => { if (pending) event.preventDefault(); }}>
                Search rental branches
              </Button>
              <Button type="button" variant="secondary" aria-disabled={pending} className="aria-disabled:cursor-wait aria-disabled:opacity-50"
                onClick={() => void search(sampleTrip, "fixture", "San Mateo, Belmont and SFO")}>Try sample trip</Button>
            </div>
            <div role="status" className="empty:mt-0!">
              {pending ? <Banner announce={false}>Checking branch combinations…</Banner> : null}
              {error ? <Banner tone="warning" announce={false}>{error}</Banner> : null}
            </div>
          </form>
        </CardBody>
      </Card>

      {result ? <SearchResults result={result.data} route={result.route} headingRef={resultsHeading} /> : null}
    </main>
  );
}

function SearchResults({ result, route, headingRef }: { result: Comparison; route: string; headingRef: Ref<HTMLHeadingElement> }) {
  const partial = result.coverage.some(({ status }) => status === "partial" || status === "unavailable" || status === "unverified");
  const available = result.options.length > 0;
  const confirmedNoCars = result.coverage.some(({ pairs }) => pairs.some(({ status }) => status === "no_cars"));
  return (
    <section className="space-y-4" aria-labelledby="results-title">
      <div>
        <h2 id="results-title" ref={headingRef} tabIndex={-1} className="scroll-mt-6 wrap-anywhere text-[24px] font-bold tracking-tight">{route}</h2>
        <p className="text-[14px] text-muted-foreground">
          <time dateTime={result.request.pickupAt}>{dateTime(result.request.pickupAt)}</time>
          {" → "}<time dateTime={result.request.returnAt}>{dateTime(result.request.returnAt)}</time>
        </p>
      </div>
      {result.environment === "fixture" ? <Banner tone="sample">Synthetic quotes and branch details for an offline comparison.</Banner> : null}
      {partial ? <Banner tone="warning">Some combinations or suppliers could not be fully checked.{" "}
        <a href="#supplier-coverage" className="font-medium underline underline-offset-4">Review supplier coverage</a>.</Banner> : null}
      {!result.recommendation && available ? <Banner tone="warning">No offer had enough information to meet the selected preferences and rank.</Banner> : null}
      {!available && confirmedNoCars
        ? <Banner>Suppliers reported no cars for the combinations they could check.</Banner> : null}
      {available ? <p className="text-[14px] text-muted-foreground">{result.rankingRule}</p> : null}
      <RentalOffers options={result.options} currency={result.currency} />
      <Card>
        <CardBody className="divide-y">
          <h3 id="supplier-coverage" tabIndex={-1} className="scroll-mt-6 pb-3 font-semibold">Supplier coverage</h3>
          {result.coverage.map((entry) => (
            <details key={entry.supplierId} className="text-[15px] open:pb-3">
              <summary className={disclosure}>{entry.supplier} · {coverageLabels[entry.status]}
                {" · "}{entry.pairsChecked}/{entry.pairsPlanned + entry.omitted.pairs} combinations attempted</summary>
              <p className="text-[14px]">Pickup catalog {entry.discovery.pickup.state} · Return catalog {entry.discovery.return.state} · {entry.quotesAttempted} quote requests
                {entry.followupsAttempted > 0 ? ` · ${entry.followupsAttempted} follow-up requests` : ""}</p>
              {entry.status === "unverified" ? <p className="text-[14px]">This supplier needs an authorized quote source.</p> : null}
              {entry.omitted.pairs > 0 ? (
                <p className="mt-2 text-[14px]">{entry.omitted.pairs} pairs were untried because of the branch limit.
                  {entry.omitted.pickups.length ? ` Omitted pickups: ${entry.omitted.pickups.map(({ name }) => name).join(", ")}.` : ""}
                  {entry.omitted.returns.length ? ` Omitted returns: ${entry.omitted.returns.map(({ name }) => name).join(", ")}.` : ""}
                </p>
              ) : null}
              <ul className="mt-2 space-y-1 text-[14px]">
                {entry.pairs.map((pair) => (
                  <li key={`${pair.pickup.id}/${pair.return.id}`}>{pair.pickup.name} → {pair.return.name} · {attemptLabels[pair.status]}{pair.reason ? ` · ${pair.reason}` : ""}</li>
                ))}
              </ul>
            </details>
          ))}
          <details className="text-[14px]">
            <summary className={disclosure}>Search audit</summary>
            <p className="mt-2 text-muted-foreground">{result.branchSelection}</p>
            <ul className="mt-2 space-y-1">
              {result.attempts.map((entry, index) => (
                <li key={index}>
                  {entry.supplierId} · {entry.source} · {entry.operation === "pickup" || entry.operation === "return" ? `${entry.operation} branches`
                    : `${entry.operation === "quote" ? "Quote" : supplementalLabels[entry.operation]} · ${entry.pickupId} → ${entry.returnId}`}
                  {" · "}{attemptLabels[entry.outcome]}{entry.reason ? ` · ${entry.reason}` : ""}
                  {" · "}<time dateTime={entry.at}>{new Date(entry.at).toLocaleTimeString()}</time>
                </li>
              ))}
            </ul>
          </details>
        </CardBody>
      </Card>
    </section>
  );
}

type Option = Comparison["options"][number];

const offersPerPage = 12;

function focusOfferHeading(heading: HTMLHeadingElement | null) {
  heading?.focus({ preventScroll: true });
}

function RentalOffers({ options, currency }: { options: Option[]; currency: string }) {
  const [limit, setLimit] = useState(offersPerPage);
  const firstNewOffer = limit - offersPerPage;
  return (
    <>
      {options.slice(0, limit).map((option, index) => (
        <OfferCard key={option.id} option={option} currency={currency}
          headingRef={firstNewOffer > 0 && index === firstNewOffer ? focusOfferHeading : undefined} />
      ))}
      {limit < options.length ? (
        <Button variant="secondary" onClick={() => setLimit(limit + offersPerPage)}>Show more offers ({options.length - limit} remaining)</Button>
      ) : null}
    </>
  );
}

function AccessLeg({ branch, leg, currency }: { branch: Option["pickup"]; leg: "pickup" | "return"; currency: string }) {
  const { access } = branch;
  const basis = { user_estimate: "User estimate", area_center: "Area-center estimate", unknown: "Travel estimate unavailable" }[access.basis];
  return (
    <div>
      <h4 className="text-[13px] font-medium text-muted-foreground">{leg === "pickup" ? "Pickup" : "Return"} · {branch.kind === "airport" ? "Airport" : "Neighborhood"}</h4>
      <p className="font-medium">{branch.name}</p>
      {branch.address ? <p className="text-[14px] text-muted-foreground">{branch.address}</p> : null}
      <p className="mt-1 text-[14px]">{access.minutes === null ? "Travel time unknown" : `${access.minutes} min`}
        {" · "}{access.costCents === null ? "Access cost unknown" : money(access.costCents, currency)}</p>
      <p className="text-[13px] text-muted-foreground">{basis}{access.straightLineKm !== null ? ` · ${access.straightLineKm} km straight line` : branch.catalogDistanceKm === undefined ? "" : ` · ${branch.catalogDistanceKm.toFixed(1)} km from catalog reference`}</p>
      {access.note ? <p className="text-[13px] text-muted-foreground">{access.note}</p> : null}
      {branch.hours ? <p className="text-[13px] text-muted-foreground">Branch hours {branch.hours}</p> : null}
      {leg === "pickup" && branch.pickupNote ? <p className="text-[13px] text-muted-foreground">{branch.pickupNote}</p> : null}
      {leg === "return" && branch.returnNote ? <p className="text-[13px] text-muted-foreground">{branch.returnNote}</p> : null}
    </div>
  );
}

function OfferHeading({ option, headingRef }: { option: Option; headingRef?: Ref<HTMLHeadingElement> }) {
  const { offer } = option;
  const heading = option.rank === 1 ? "Recommended among checked offers" : option.rank ? `Rank ${option.rank}`
    : option.status === "provisional" ? "Incomplete estimate" : "Outside preferences";
  return (
    <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div className="space-y-1">
        <p className={option.rank === 1 ? "text-[14px] font-semibold text-primary-strong" : "text-[13px] font-medium text-muted-foreground"}>{heading}</p>
        <h3 ref={headingRef} tabIndex={headingRef ? -1 : undefined} className="text-[17px] font-semibold">{option.supplier} · {offer.vehicle}</h3>
      </div>
      <div className="tabular">
        <p className={option.rank === 1 ? "text-[28px] font-bold leading-none tracking-tight" : "text-[21px] font-semibold leading-tight"}>{option.estimatedTotalCents === null ? "Total unknown" : money(option.estimatedTotalCents, offer.currency)}</p>
        <p className="text-[13px] text-muted-foreground">Rental and branch access</p>
      </div>
    </div>
  );
}

function OfferCard({ option, currency, headingRef }: { option: Option; currency: string; headingRef?: Ref<HTMLHeadingElement> }) {
  const { offer, source } = option;
  return (
    <Card className={option.rank === 1 ? "border border-primary/35!" : undefined}>
      <CardBody className="space-y-4">
        <OfferHeading option={option} headingRef={headingRef} />
        <div className="grid gap-3 border-t pt-3 sm:grid-cols-2">
          <AccessLeg branch={option.pickup} leg="pickup" currency={currency} />
          <AccessLeg branch={option.return} leg="return" currency={currency} />
        </div>
        {option.reasons.length ? <p className="text-[14px] text-muted-foreground">{option.reasons.join(" ")}</p> : null}
        <details className="border-t text-[14px]">
          <summary className={disclosure}>Price and quote details</summary>
          <dl className="mt-2 grid grid-cols-[1fr_auto] gap-x-4 gap-y-1">
            {Object.entries(chargeLabels).map(([key, label]) => {
              const charge = option.charges[key as keyof typeof chargeLabels];
              return <div key={key} className="contents"><dt>{label}</dt>
                <dd className="tabular text-right">{typeof charge === "number" ? money(charge, offer.currency) : charge === "included" ? "Included" : "Unknown"}</dd></div>;
            })}
            <dt className="font-medium">{option.rentalTotalCents === null ? "Known rental subtotal" : "Rental total"}</dt>
            <dd className="tabular text-right">{option.knownRentalCents === null ? "Unknown" : money(option.knownRentalCents, offer.currency)}</dd>
          </dl>
          {offer.supplierEstimateCents !== undefined ? (
            <p className="mt-2">Supplier rental estimate {money(offer.supplierEstimateCents, offer.currency)}</p>
          ) : null}
          {offer.pickupHours ? <p className="mt-1">Pickup hours {offer.pickupHours}</p> : null}
          {offer.returnHours ? <p className="mt-1">Return hours {offer.returnHours}</p> : null}
          {offer.rentalTerms?.map((term) => <p key={term} className="mt-1">{term}</p>)}
          <p className="mt-2">{offer.cancellation ?? "Cancellation terms unknown."}</p>
          {offer.providerReference ? <p className="mt-1">Source reference {offer.providerReference}</p> : null}
          <p className="mt-1 text-muted-foreground">{source.url
            ? <a className="text-primary underline" href={source.url} target="_blank" rel="noreferrer">{source.id}</a> : source.id}
            {offer.quotedAt ? <>{" · "}<time dateTime={offer.quotedAt}>Quoted {new Date(offer.quotedAt).toLocaleString()}</time></> : null}
            {" · "}<time dateTime={source.observedAt}>Observed {new Date(source.observedAt).toLocaleString()}</time></p>
        </details>
        {offer.supplementalEvidence?.length ? (
          <details className="text-[14px]">
            <summary className={disclosure}>Supplier rules and counter evidence</summary>
            <div className="mt-2 space-y-4">
              {offer.supplementalEvidence.map((evidence) => (
                <section key={evidence.operation} className="space-y-1">
                  <h4 className="font-medium">{supplementalLabels[evidence.operation]}</h4>
                  <p>{evidence.summary}</p>
                  {evidence.amounts ? (
                    <dl>{Object.entries(evidence.amounts).map(([key, amount]) => (
                      <div key={key} className="flex justify-between gap-2">
                        <dt>{supplementalAmounts[key as keyof typeof supplementalAmounts]}</dt>
                        <dd>{money(amount, offer.currency)}</dd>
                      </div>
                    ))}</dl>
                  ) : null}
                  {evidence.lineItems?.length ? (
                    <ul>{evidence.lineItems.map((item, index) => (
                      <li key={index}>{item.name ?? item.category}
                        {item.amountCents !== undefined ? ` · ${money(item.amountCents, offer.currency)}` : ""}
                        {item.percentage !== undefined ? ` · ${item.percentage}%` : ""}
                        {item.basis ? ` · ${item.basis}` : ""} · {chargeInclusion[item.inclusion]}</li>
                    ))}</ul>
                  ) : null}
                  {evidence.details?.length ? <ul>{evidence.details.map((detail) => <li key={detail}>{detail}</li>)}</ul> : null}
                  <p className="text-muted-foreground">
                    {evidence.providerReference ? `${evidence.providerReference} · ` : ""}
                    {evidence.observedAt ? <><time dateTime={evidence.observedAt}>{new Date(evidence.observedAt).toLocaleString()}</time>{" · "}</> : null}
                    <a className="text-primary underline" href={evidence.sourceUrl} target="_blank" rel="noreferrer">Source documentation</a>
                  </p>
                </section>
              ))}
            </div>
          </details>
        ) : null}
      </CardBody>
    </Card>
  );
}
