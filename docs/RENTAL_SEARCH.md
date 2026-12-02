# Standalone rental comparison

Guido compares pickup and return branches without an email account, LLM, or
vendor credentials. The browser app, HTTP API, and CLI share the same search.

## Run it

Use Node.js 24 or later. Dependency installation requires network access. Sample
searches run offline after installation.

```sh
npm ci --omit=optional
npm --prefix frontend ci
npm --prefix frontend run build
npm run rental:serve
```

Open `http://127.0.0.1:3000/search` and select **Try sample trip**. The sample
covers San Mateo, Belmont, and SFO, with synthetic branch details and June
2030 rates. It quotes nine ordered pairs. From Belmont, returning to SFO is
cheapest, returning to San Mateo costs more, and returning to Belmont costs
the most. SFO to Belmont has a separate price. San Mateo to SFO has an
unknown one-way charge. The audit-trail demo is at
`http://127.0.0.1:3000/?demo`.

Run the same sample from the command line, or pass a trip on standard input
with `-`. Omit `--fixture` to use configured live sources.

```sh
npm run --silent rental:search -- --fixture examples/rental-trip.json
curl --fail-with-body http://127.0.0.1:3000/api/rental-search \
  --json "$(jq -c '{environment:"fixture",trip:.}' examples/rental-trip.json)"
```

The standalone process binds to loopback by default. Set `HOST` and `PORT`
for your host. Put authentication and HTTPS at the ingress before exposing the
service beyond your machine. The standalone server serves the search and demo
and accepts two concurrent searches. During frontend development, Vite proxies
search requests to the standalone process on port 3000.

### Local container

```sh
docker build -t guido-rental .
docker run --rm -p 127.0.0.1:3000:3000 guido-rental
docker run --rm --network none guido-rental node bin/rental-search.ts --fixture examples/rental-trip.json
```

The default image runs the CLI, HTTP API, and Travelport adapter without
Chromium. Build `docker build --target browser -t guido-rental-browser .` if
you configure a Playwright source.

If your build network uses a custom certificate authority, pass its PEM with
`docker build --secret id=guido_build_ca,src=/path/to/ca.pem -t guido-rental .`.

For live searches, mount your provider config and optional modules read-only
and set `GUIDO_RENTAL_CONFIG` to the mounted JSON path. Supply any module
credentials through the host environment.

## Trip input

See [the sample request](../examples/rental-trip.json). `pickupAt` and
`returnAt` are timestamps with the UTC offset for each location and date.
`origin.area` and `destination.area` are city or area labels understood by
your location source. When the destination is omitted Guido uses the origin.
Put any more precise address or label in the optional `label` field,
and coordinates in `coordinates: { latitude, longitude }`. The city or area
and rental criteria are shared with the selected source. The optional label,
coordinates, candidate selections, and private access estimates stay in Guido.

Either endpoint can include `candidateBranches` to select known locations
by `{ supplier, branchId }`, or `accessByBranch` to supply your own travel
estimates. Each estimate has `supplier`, `branchId`, optional `minutes`,
optional `costCents`, and optional `note`. Use the requested currency.
Pickup estimates go from the origin to the branch. Return estimates go from
the branch to the destination. If you return to the same address, include an
explicit `destination` with its own estimates. Omitting the destination
reuses the origin's location only. When a cost or time is unavailable, Guido
marks that value unknown. With coordinates for both points it also calculates
straight-line distance.

Preferences include `priority` (`total_cost`, `pickup_access`, or
`return_access`), `oneWay` (defaults to true), `pickupKind` and `returnKind`
(`airport` or `non_airport`), `driverAge`, `drivers`, `carClass`,
`minSeats`, `currency`, `maxPickupMinutes`, `maxReturnMinutes`, and
`maxTotalCents`. Charge and cost fields hold integer hundredths of the
requested currency. The browser form exposes common preferences and uses USD.
The API and CLI also accept individual branch and access overrides.

## Configure quote sources

Live searches report Hertz, Avis, and Enterprise separately. Set
`GUIDO_RENTAL_CONFIG=/path/to/providers.json` or use the CLI's `--config`
option. IDs are `hertz`, `avis`, and `enterprise`. Each supplier may
have an ordered list of sources and a `limits` object. Guido shows suppliers
without configured sources as unverified. The offline sample is selected
explicitly.

### Travelport Universal API

The [sample configuration](../examples/rental-providers.travelport.json)
sets up the Travelport adapter for all three brands. Use a Travelport market
code as the travel area or configure a coarse name with one or more airport
or city codes. For example, the Bay Area configuration starts at SFO, OAK,
and SJC. The adapter queries each configured market on each leg's local date
and deduplicates the returned station IDs. A station ID includes the provider,
vendor, market, station type, and vendor location number. A location number
alone can identify several different stations.

Travelport Universal API uses SOAP for shopping. Guido sends
`VehicleLocationReq` and exact-station `VehicleSearchAvailabilityReq` to the
official regional `VehicleService` endpoint. Vehicle Matrix estimates cover
suppliers with Inside Availability on the provisioned connection. Guido
checks the returned supplier, station IDs, and rental times before retaining
a Matrix offer.

After attempting the selected ordered pairs, Guido checks up to two of the
lowest reported estimates per supplier. The follow-up requests use the same
search deadline and supplier pacing as the primary search. The default is
six extra operations, configurable with `limits.followupRequests`
(`0` disables them).

- **Vehicle Rules** uses the unbooked `VehicleRulesLookup` with the selected
  rate code, explicit vehicle modifiers, the ordered station identifiers,
  and any rate tokens from the Matrix reply. Guido leaves these requests
  untried when the Matrix omits selectors or the rate carries a qualifier
  such as a corporate or promotional code. Matched replies can show charge
  lines, inclusion indicators, drop-off amounts, and policy text.
- **Location Details** requests each counter independently using the exact
  station number and that leg's local date. The schema requires an end time,
  so the counter lookup supplies the following local day. The rental quote
  keeps its original dates. The reply can show addresses, counter hours,
  shuttle information and renter policies. It does not echo station IDs or
  dates, so Guido shows these as counter information and keeps Matrix hours
  separate.
- A blocked or throttled source stops further requests for that supplier
  during the search. Failures or an expired budget leave the original
  Matrix quote visible. The audit counts every follow-up that started
  separately from primary pairs.

**Ranking boundary.** The 1G Vehicle Rules sample omits station identifiers
and the v54 response has no rental-time echo. The schema's primary-driver-age
modifier applies to Worldspan (`1P`). Rules may report a mandatory-charge
total and individual lines with distinct inclusion and frequency values.
Those fields alone do not establish which mandatory or driver charges apply
to this exact traveler and itinerary. Guido shows matching amounts and
policies as evidence and keeps Travelport estimates provisional. Confirming
an all-in price also requires directed branch-access costs.

### Verify authorized live access

- Provision a Travelport Universal API SOAP/XML production account and
  Target Branch/Work Area Branch for Galileo `1G`, Vehicle v54 and your
  region. Configure `GUIDO_TRAVELPORT_USERNAME`,
  `GUIDO_TRAVELPORT_PASSWORD`, and `GUIDO_TRAVELPORT_TARGET_BRANCH` from
  the deployment's secret store.
- Confirm read access to Vehicle Location List, exact-pair Vehicle Matrix,
  Vehicle Rules, and Location Details. Verify Inside Availability separately
  for Hertz `ZE`, Avis `ZI`, and Enterprise `ET` in each target market.
- For each vendor, use a synthetic future itinerary and two published
  stations. Verify discovery, exact same-station quotes, both directions of
  one-way quotes, returned identifiers and codes, and access or rate-limit
  behavior. Check whether each Matrix reply supplies the required public-rate
  selectors and whether rules preserve the selected rate and each station.
- Reconcile exact mandatory charges, drop fees, driver eligibility and fees,
  cancellation, and each leg's hours against an authorized supplier quote
  for the same criteria. Where 1G supplies only listings or estimates, an
  authorized rate source with traveler-specific pricing and itemized
  mandatory charges is required before enabling ranked totals. Configure
  Guido's request caps and pacing to match the account limits.

### Offline schema conformance

The synthetic fixtures can validate their actual SOAP requests and responses
against the official release 25.2.4.0024 Vehicle v54 archive. The verified
archive SHA-256 is
`3f41fd78fc64b9793b931b09920aea5d790ed677b67cf20a18e266752c9cf7a0`.
Download the linked release, extract it, and set
`GUIDO_TRAVELPORT_V54_SCHEMA_DIR` to the directory containing
`vehicle_v54_0` and `common_v54_0`. With Python and lxml installed, run
`node --test test/rental-travelport-followups.test.mjs`. The normal suite
runs the synthetic scenarios without the external schema files.

[Official schema downloads](https://support.travelport.com/webhelp/uapi/content/Getting_Started/Universal_API_Schemas_and_WSDLs.htm) ·
[Travelport credentials](https://support.travelport.com/webhelp/uapi/Content/Getting_Started/Easy_Overview/Getting_Credentials.htm) ·
[Vehicle location list](https://support.travelport.com/webhelp/uapi/Content/Vehicle/Vehicle_Location/Vehicle_Location_List.htm) ·
[Vehicle Matrix](https://support.travelport.com/WebHelp/uAPI/Content/Vehicle/Vehicle_Matrix/Vehicle_Matrix.htm) ·
[Vehicle Rules](https://support.travelport.com/webhelp/uapi/Content/Vehicle/Vehicle_Rules/Vehicle_Rules.htm) ·
[Galileo rules sample](https://support.travelport.com/webhelp/uapi/Content/SampleWeb/XMLFiles/1G_Air_Vehicle_Hotel/VehicleRules-1G.htm) ·
[Location details](https://support.travelport.com/webhelp/uapi/Content/Vehicle/Vehicle_Location_Details/Vehicle_Location_Details.htm)

Other documented options include the Avis Budget Group developer program,
which requires its Cars API application subscription, OAuth credentials, and
separate production access. Hertz and Enterprise identify agency GDS
channels. Use an authorized agency or distribution shopping entitlement to
verify station IDs, available brands, quotes, and rate rules for those
channels. The separate Hertz ChatGPT connector can verify public location
lookup. Its vehicle tool starts checkout, which is outside the search flow.

[Avis Budget Group access](https://developer.avis.com/getting-started) ·
[Hertz travel advisors](https://www.hertz.com/us/en/partners/travel) ·
[Enterprise GDS guides](https://ta.enterprise.com/)

### Structured HTTPS source

Use the `structured` source when an authorized supplier or licensed pricing
gateway can attest to the exact ordered station pair and return itemized,
traveler-specific prices. This protocol is Guido's normalized contract, not a
direct integration with any unconfigured reseller or consumer booking site.

```json
{
  "id": "licensed-prices",
  "kind": "structured",
  "catalogUrl": "https://pricing.example.com/car-catalog",
  "quoteUrl": "https://pricing.example.com/car-quotes",
  "catalogByDate": true,
  "bearerEnv": "GUIDO_RENTAL_PRICING_TOKEN"
}
```

Both URLs must have the same origin and be controlled by the operator's
authorized source. Configure the optional bearer in the server's secret
store, never in a config file or public client. Use HTTPS for production.
Without a bearer, loopback HTTP can be used for local fixtures. Requests
are read-only JSON POSTs; neither endpoint can make a booking. Guido does
not follow redirects and stops using a source for that search after denied
access or rate limitation.

- The catalog receives `{area, currency, at?, cursor?}` and returns
  Guido's `{branches, partialReason?, nextCursor?}` catalog. When available,
  provide defensible travel time and costs in the request currency for
  `centerToPickup` and `returnToCenter`, independently. These access
  estimates are not supplier rental fees. Unknown access costs stay unknown.
- The quote endpoint receives an ordered pair and the actual trip criteria:
  `pickupId`, `returnId`, `pickupAt`, `returnAt`, `currency`, `driverAge`,
  `drivers`, and optional `carClass` and `minSeats`. Return
  `{request, quote}`. The response's `request` **must be confirmed from
  upstream results or guaranteed by the exact-pair upstream operation**,
  not blindly copied from Guido's input. The regular `quote` variant is
  `available`, `no_cars`, or `unavailable`. Return `no_cars` only if the
  authorized source checked this exact pair and criteria; absence from a
  regional, capped or incomplete search does not prove it.
- Each available offer needs a source `providerReference`, `quotedAt`,
  and matching currency. A complete offer must report each mandatory charge
  category and a `supplierEstimateCents` that reconciles to the charge sum.
  Use zero only for a source-confirmed nonapplicable fee and `"included"`
  only when the source explicitly confirms the fee is in another amount.
  Leave unknown amounts null and disclose any conditions; do not present
  restricted, expired or membership-only fares as comparable public rates.
  Guido rejects missing or inconsistent quote evidence and leaves
  incomplete or stale quotes unranked. Authenticated endpoint URLs and
  upstream signed links are not published.

Run the offline comparison acceptance test with
`node --test test/rental-structured.test.mjs`. It uses the actual standalone
HTTP entry point with separate synthetic sources for Avis, Hertz, and
Enterprise. This is not evidence of live inventory, agreement or entitlement.
Before announcing coverage, configure an authorized source and reconcile a
real pilot quote per brand in each of the two one-way directions and on a
same-station route, with bookings disabled. Retain exact station and quote
references, dates, mandatory costs, and which branches remained unchecked.

### Playwright source

For an authorized browser feed, use a source with `kind: "playwright"`,
`id`, `catalogUrl`, and `quoteUrl`. Install the optional browser package
with `npm ci` and its Chromium binary with `npx playwright install chromium`.
Set `GUIDO_CHROMIUM_EXECUTABLE` to use system Chromium.

The adapter opens an operator-configured public HTTPS endpoint for each
catalog or quote request. Loopback HTTP is supported for local tests. Each
response is an `application/json` document or HTML containing the JSON
in `<script id="guido-data" type="application/json">`. Playwright uses a
fresh browser context, disables page scripts and subresources, and makes
only GET requests to the configured read-only URLs. Redirects, sign-in
walls, and access challenges yield unavailable results. Browser integrations
must have permission for automated reading of the configured URLs.

- The catalog gets `area`, `currency`, and the opaque `cursor` on follow-up
  requests. It returns `{ branches }` and may include `nextCursor` or
  `partialReason`. A branch has `id`, `name`, and `kind`, with
  optional `address`, `coordinates`, `centerToPickup`, `returnToCenter`,
  `pickupNote`, and `returnNote`. The two center estimates have
  `minutes`, `costCents`, and an optional `note`. IDs must identify the
  same physical branch regardless of which area or source returned them.
- The quote gets `pickupId`, `returnId`, `pickupAt`, `returnAt`,
  `currency`, `driverAge`, `drivers`, and optional `carClass` and `minSeats`. Return
  `{ status: "available", offers: [...] }`, `{ status: "no_cars" }`, or
  `{ status: "unavailable", reason: "..." }`. A confirmed empty result
  applies to this exact pair and trip only.
- An offer has `id`, `vehicle`, `carClass`, `currency`, and `charges`.
  Include `seats`, `cancellation`, and supplier `quotedAt` if available.
  Use `supplierEstimateCents` for an estimate with unresolved mandatory
  charges. This field is displayed separately from the verified total.
  Use `sourceUrl` for public evidence without secrets or traveler details.
  Playwright uses same-origin evidence URLs and strips query and fragment.
- Charge keys are `base`, `taxes`, `airport`, `oneWay`, `youngDriver`,
  `additionalDriver`, and `otherMandatory`. Use a number for a separately
  known amount, including zero for a confirmed absence, `"included"` when
  already accounted for in another known charge, and `null` or omission for
  unknown amounts. The base itself must be numeric for a complete rental
  total. Supply a verified bundled amount as base with the covered charges
  marked included. Put mandatory charges that are outside that total in
  their applicable fields.

### Tool modules

For a source with `kind: "module"`, set its `id`, `file`, and optional
`settings`. A trusted local module exports `createTool(settings)`, returning
async `listBranches(input, signal)` and `quote(input, signal)`, with optional
`close()`. Set `catalogByDate: true` to receive `at` and query each leg's date
separately. Both return the structures above and should honor the abort
signal. `settings` is the JSON object from the chosen source. Use module
configuration for optional credentialed shopping tools and read-only public
pages with a different shape. Keep credentials in the module's environment.
The caller cannot choose module files or URLs. See
[request and response types](../lib/rental/contracts.ts).

Sources for one supplier are tried in order. An unavailable or partial catalog
can be supplemented by the next source. An incomplete or failed pair can be
quoted by the next source using the same branch IDs. An offer ID identifies
the same offering across that supplier's sources. Each displayed offer uses
one source's price breakdown. Keep both offers under distinct IDs when they
represent different rate plans or vehicles.

## Read the result

By default, Guido selects up to six branches per supplier and leg using
travel time, distance and station ID. It represents airport and neighborhood
stations when available. Each ordered pickup × return combination gets its
own request, including same-branch and reverse pairs. With one-way disabled,
only same-branch combinations are eligible. Trip criteria stay constant.

Default limits per supplier and search are six catalog pages per leg,
36 quote requests including fallbacks, three concurrent pair operations,
an eight-second operation timeout, and a 35-second search deadline. Tune
`branchesPerLeg`, `catalogPagesPerLeg`, `quoteRequests`, and `intervalMs`
in the supplier's `limits` object. Travelport starts operations at least
750 ms apart within each supplier search by default. The operator is
responsible for account-wide limits across suppliers, searches, and process
replicas.

The audit includes completed, partial, unavailable and untried results,
catalog continuation limits, and omitted stations. Its attempt count
includes only adapter calls that started. A deadline or cancellation leaves
queued pairs untried. Coverage applies to the selected markets, returned
pages, and request budget.

A recommended offer has a complete mandatory rental price, both branch
access cost estimates, and enough information to meet the selected criteria.
The total is an estimate using those access costs. A provisional offer with
unknown charges or access costs exposes its known subtotal and remains
unranked. Only quote currency matching the request can be ranked. The
result records supplier quote time when provided and Guido's observation time.
Quotes already more than 60 minutes old when observed stay unranked. Their
reported charges remain visible, and Guido tries eligible fallback sources.
Sources that omit a quote time can still supply a rankable quote.
Search stops at comparison. The standalone service has only the rental search
API and the two views.

## Verify

```sh
npm test
npm run typecheck
npm --prefix frontend run build
npm run test:browser
```

The browser test uses Playwright Chromium and a local synthetic HTTP source.
It checks the UI and fixture entry point, each ordered pair with constant
criteria, source evidence, blocked responses, and the read-only behavior.
Set `GUIDO_CHROMIUM_EXECUTABLE` if using system Chromium.
