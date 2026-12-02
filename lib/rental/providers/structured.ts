import { z } from "zod";
import { catalogSchema, chargeKeys, quoteSchema, ToolReadError, type QuoteRequest, type Tool } from "../contracts.ts";
import { publicReadUrl } from "../playwright.ts";

const maxBytes = 512 * 1024;
const maxFutureQuoteMs = 5 * 60_000;
const echoSchema = z.strictObject({
  pickupId: z.string(), returnId: z.string(),
  pickupAt: z.iso.datetime({ offset: true }), returnAt: z.iso.datetime({ offset: true }),
  currency: z.string(), carClass: z.string().optional(), minSeats: z.int().optional(),
  driverAge: z.int(), drivers: z.int(),
});
const quoteEnvelope = z.strictObject({ request: echoSchema, quote: quoteSchema });

function confirmsRequest(actual: z.infer<typeof echoSchema>, requested: QuoteRequest) {
  // Compare both local clocks and instants when checking timestamps. An offset spelling
  // change (e.g. Z vs +00:00) is harmless, a change of branch-local clock is not.
  const sameDate = (a: string, b: string) => Date.parse(a) === Date.parse(b) && a.slice(0, 16) === b.slice(0, 16);
  return actual.pickupId === requested.pickupId && actual.returnId === requested.returnId
    && sameDate(actual.pickupAt, requested.pickupAt) && sameDate(actual.returnAt, requested.returnAt)
    && actual.currency === requested.currency && actual.carClass === requested.carClass && actual.minSeats === requested.minSeats
    && actual.driverAge === requested.driverAge && actual.drivers === requested.drivers;
}

export function structuredTool(options: { catalogUrl: string; quoteUrl: string; bearer?: string }): Tool {
  const catalogUrl = publicReadUrl(options.catalogUrl);
  const quoteUrl = publicReadUrl(options.quoteUrl);
  if (catalogUrl.origin !== quoteUrl.origin) throw new Error("Structured catalog and quote endpoints must share an origin.");
  if (options.bearer && catalogUrl.protocol !== "https:") throw new Error("Structured bearer authentication requires HTTPS.");

  async function read(endpoint: URL, input: object, signal: AbortSignal) {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: "POST", redirect: "error", signal,
        headers: {
          "Accept": "application/json", "Content-Type": "application/json",
          ...(options.bearer ? { Authorization: `Bearer ${options.bearer}` } : {}),
        },
        body: JSON.stringify(input),
      });
    } catch {
      signal.throwIfAborted();
      throw new ToolReadError("The configured structured pricing source could not be reached.");
    }
    try {
      if ([401, 403, 429, 451].includes(response.status)) {
        throw new ToolReadError("The structured pricing source denied access or reached its request limit.", true);
      }
      if (response.status !== 200 || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        throw new ToolReadError("The structured pricing source did not return a JSON result.");
      }
      if (Number(response.headers.get("content-length")) > maxBytes || !response.body) {
        throw new ToolReadError("The structured pricing document is missing or exceeds the size limit.");
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let text = "";
      let bytes = 0;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return JSON.parse(text + decoder.decode()) as unknown;
          bytes += value.byteLength;
          if (bytes > maxBytes) throw new ToolReadError("The structured pricing document exceeds the size limit.");
          text += decoder.decode(value, { stream: true });
        }
      } finally {
        reader.releaseLock();
      }
    } finally {
      await response.body?.cancel().catch(() => {});
    }
  }

  return {
    async listBranches(input, signal) {
      return catalogSchema.parse(await read(catalogUrl, input, signal));
    },
    async quote(input, signal) {
      const envelope = quoteEnvelope.parse(await read(quoteUrl, input, signal));
      if (!confirmsRequest(envelope.request, input)) {
        return { status: "unavailable", reason: "The structured pricing source did not confirm this exact route and renter criteria." };
      }
      if (envelope.quote.status !== "available") return envelope.quote;
      const offers = envelope.quote.offers;
      if (offers.some(({ quotedAt, providerReference, currency, charges, supplierEstimateCents }) => {
        if (!quotedAt || !providerReference || Date.parse(quotedAt) - Date.now() > maxFutureQuoteMs || currency !== input.currency) return true;
        if (!chargeKeys.every((key) => charges[key] != null)) return false;
        const total = chargeKeys.reduce((sum, key) => sum + (typeof charges[key] === "number" ? charges[key] : 0), 0);
        return typeof charges.base !== "number" || total !== supplierEstimateCents;
      })) {
        return { status: "unavailable", reason: "The structured pricing source did not provide reconcilable quote evidence." };
      }
      return {
        ...envelope.quote,
        // Only the configured source's canonical URL is published, never a signed source link.
        offers: offers.map(({ sourceUrl: _sourceUrl, supplementalEvidence: _supplementals, ...offer }) =>
          ({ ...offer, ...(options.bearer ? {} : { sourceUrl: quoteUrl.href }) })),
      };
    },
  };
}
