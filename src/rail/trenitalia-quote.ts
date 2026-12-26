import { validateQuote } from "./booking.ts";
import { stationMatches, stationSearchTerm } from "../station-names.ts";
import { AppError, type Location, type RailSearchInput } from "../domain.ts";
import type { RailQuote, RailQuoteProvider } from "./provider.ts";
import { InFlight, TtlCache } from "../cache.ts";
import { romeDay } from "../time.ts";
import { checkTimeout, discardBody, requestSignal, responseJson } from "../upstream.ts";
import { fareAmount, fareCurrency } from "../fares.ts";

const base = "https://www.lefrecce.it/Channels.Website.BFF.WEB/website";

export class TrenitaliaQuoteProvider implements RailQuoteProvider {
  readonly id = "trenitalia" as const;
  readonly #fetch: typeof fetch;
  readonly #quotes = new InFlight<RailQuote[]>();
  readonly #catalog = new InFlight<Location[]>();
  readonly #cache = new TtlCache<RailQuote[]>(60_000);
  readonly #locations = new TtlCache<Location[]>(3_600_000);
  constructor(fetcher: typeof fetch = fetch) { this.#fetch = fetcher; }

  async searchLocations(query: string, signal?: AbortSignal): Promise<Location[]> {
    const term = stationSearchTerm(query);
    const cached = this.#locations.get(term);
    if (cached !== undefined) return cached;
    return this.#catalog.run(term, signal, shared => this.loadLocations(term, shared));
  }

  private async loadLocations(query: string, signal: AbortSignal): Promise<Location[]> {
    const locations = array(await this.request(signal, `/locations/search?${new URLSearchParams({ name: query, limit: "50" })}`)).map((raw) => {
      const row = object(raw), name = requiredString(row.name);
      if (typeof row.id !== "number" || !Number.isSafeInteger(row.id)) throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid Trenitalia station ID", 502);
      return { provider: this.id, id: `IT::StopPlace:otherTRENITALIA:${row.id}`, name, city: name, source: "live" as const, observedAt: new Date().toISOString() };
    });
    this.#locations.set(query, locations);
    return locations;
  }

  async searchQuotes(input: RailSearchInput, signal?: AbortSignal): Promise<RailQuote[]> {
    const key = JSON.stringify(input), cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    return this.#quotes.run(key, signal, shared => this.loadQuotes(input, key, shared));
  }

  private async loadQuotes(input: RailSearchInput, key: string, signal: AbortSignal): Promise<RailQuote[]> {
    const [origin, destination] = await Promise.all([this.location(signal, input.origin), this.location(signal, input.destination)]);
    const quotes: RailQuote[] = [], seen = new Set<string>(), observedAt = new Date().toISOString();
    for (let offset = 0; offset < 100; offset += 10) {
      const data = object(await this.request(signal, "/ticket/solutions", {
        departureLocationId: origin, arrivalLocationId: destination, departureTime: `${input.date}T00:00:00.000`, adults: input.adults, children: input.children,
        criteria: { frecceOnly: false, regionalOnly: false, intercityOnly: false, tourismOnly: false, noChanges: false, order: "DEPARTURE_DATE", offset, limit: 10 },
        advancedSearchRequest: { bestFare: false },
      }));
      const solutions = array(data.solutions);
      let nextDay = false;
      for (const entry of solutions) {
        const solution = object(object(entry).solution);
        const departureDay = romeDay(requiredString(solution.departureTime));
        if (departureDay > input.date) { nextDay = true; continue; }
        if (departureDay < input.date) continue;
        const status = optionalString(solution.status), price = optionalObject(solution.price);
        const amount = fareAmount(price.amount);
        const nodes = array(solution.nodes).map(object);
        const trainNumbers = nodes.map((node) => trainNumber(object(node.train)));
        const quote: RailQuote = {
          trainNumbers,
          departure: requiredString(solution.departureTime), arrival: requiredString(solution.arrivalTime), available: status === "SALEABLE",
          price: status === "SALEABLE" && amount !== null && price.currency != null && price.hideAmount !== true
            ? { amount, currency: fareCurrency(price.currency), observedAt, source: "Trenitalia lefrecce quote" }
            : null,
          observedAt,
          source: "Trenitalia lefrecce booking search",
          legs: nodes.map((node, index) => {
            const train = object(node.train);
            return {
              trainNumber: trainNumber(train),
              ...(train.urban === true || train.acronym === "UB" ? {
                transportMode: "urban_transfer" as const,
                ...transferFare(train),
                ...(typeof train.denomination === "string" ? { description: String(train.denomination) } : {}),
              } : {}),
              origin: { id: optionalString(node.bdoOrigin) ?? requiredString(node.origin), name: requiredString(node.origin) },
              destination: { id: optionalString(nodes[index + 1]?.bdoOrigin) ?? requiredString(node.destination), name: requiredString(node.destination) },
              departure: requiredString(node.departureTime),
              arrival: requiredString(node.arrivalTime),
            };
          }),
        };
        validateQuote(quote);
        const id = optionalString(solution.id)?.trim();
        const identity = id ? "id:" + id : JSON.stringify(quote.legs.map(leg =>
          [leg.trainNumber, leg.origin.id, leg.destination.id, leg.departure, leg.arrival]));
        if (seen.has(identity)) continue;
        seen.add(identity);
        quotes.push(quote);
      }
      if (solutions.length < 10 || nextDay) break;
      if (offset === 90) throw new AppError("QUOTE_UNAVAILABLE", "Trenitalia quote result exceeded the pagination safety limit", 503);
    }
    signal?.throwIfAborted();
    this.#cache.set(key, quotes);
    return quotes;
  }

  private async location(signal: AbortSignal | undefined, name: string): Promise<number> {
    const embedded = /^IT::StopPlace:(?:otherTRENITALIA:)?(\d+)$/.exec(name)?.[1];
    if (embedded !== undefined && Number.isSafeInteger(Number(embedded))) return Number(embedded);
    const matches = stationMatches(await this.searchLocations(name, signal), name);
    if (matches.length !== 1) throw new AppError(matches.length > 1 ? "AMBIGUOUS_LOCATION" : "UNKNOWN_LOCATION", "Trenitalia location was not resolved exactly", 400);
    return Number(matches[0]!.id.split(":").at(-1));
  }

  private async request(signal: AbortSignal | undefined, path: string, body?: object): Promise<unknown> {
    let response: Response;
    try { response = await this.#fetch(`${base}${path}`, { method: body === undefined ? "GET" : "POST", headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), signal: requestSignal(signal, 5_000) }); }
    catch (error) { checkTimeout(error); throw new AppError("QUOTE_UNAVAILABLE", "Trenitalia quote request failed", 503); }
    if (!response.ok) await discardBody(response);
    if (response.status === 429) throw new AppError("RATE_LIMITED", "Trenitalia quote rate limit reached", 429);
    if (!response.ok) throw new AppError("QUOTE_UNAVAILABLE", `Trenitalia quote returned HTTP ${response.status}`, 503);
    return responseJson(response, "Trenitalia quote", 2_000_000);
  }
}

function transferFare(train: Record<string, unknown>) {
  const fields = [train.trainCategory, train.denomination, train.description].filter((field): field is string => typeof field === "string");
  if (fields.some(field => /\b(?:not\s+included|non\s+inclus[oa]|esclus[oa]\s+dal\s+prezzo|excluded\s+from\s+the\s+price)\b/i.test(field))) return { includedInPrice: false };
  if (fields.some(field => /\b(?:included\s+in\s+(?:the\s+)?price|inclus[oa]\s+nel\s+prezzo)\b/i.test(field))) return { includedInPrice: true };
  return {};
}
function object(value: unknown): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AppError("INCOMPATIBLE_RESPONSE", "Incompatible Trenitalia quote response", 502); return value as Record<string, unknown>; }
function optionalObject(value: unknown) { return value === undefined || value === null ? {} : object(value); }
function array(value: unknown): unknown[] { if (!Array.isArray(value)) throw new AppError("INCOMPATIBLE_RESPONSE", "Incompatible Trenitalia quote response", 502); return value; }
function optionalString(value: unknown) { return typeof value === "string" || typeof value === "number" ? String(value) : undefined; }
function requiredString(value: unknown) { const result = optionalString(value); if (result === undefined) throw new AppError("INCOMPATIBLE_RESPONSE", "Missing Trenitalia quote time", 502); return result; }
function trainNumber(train: Record<string, unknown>) { return optionalString(train.name) ?? optionalString(train.description) ?? optionalString(train.acronym) ?? "UNKNOWN"; }
