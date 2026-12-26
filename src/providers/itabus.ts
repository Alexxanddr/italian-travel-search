import { AppError, type Journey, type Location, type SearchInput } from "../domain.ts";
import { observedJourneys, type Provider } from "./provider.ts";
import { InFlight, TtlCache } from "../cache.ts";
import { romeDay } from "../time.ts";
import { checkTimeout, discardBody, requestSignal, responseJson } from "../upstream.ts";
import { fareAmount, fareCurrency } from "../fares.ts";

const baseUrl = "https://app.itabus.it/on/demandware.store/Sites-ITABUS-Site/it";
function bookingUrl(input: SearchInput): string {
  const params = new URLSearchParams({ origin: input.origin, destination: input.destination, datestart: input.date, adults: String(input.adults), children: String(input.children) });
  return `https://app.itabus.it/it/search?${params}`;
}
const timeoutMs = 5_000;
const locationCacheMs = 60 * 60_000;
const journeyCacheMs = 60_000;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type RecordValue = Record<string, unknown>;
type Station = Location & { parent?: string; synonyms: string[] };

function record(value: unknown, field: string): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `Itabus field ${field} is invalid`, 502);
  }
  return value as RecordValue;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `Itabus field ${field} is invalid`, 502);
  }
  return value;
}

function durationMinutes(value: unknown, departure: string, arrival: string): number {
  const difference = (Date.parse(arrival) - Date.parse(departure)) / 60_000;
  if (!Number.isFinite(difference) || difference < 0) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Itabus travel duration is invalid", 502);
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string") {
    const clock = /^(\d{1,2}):([0-5]\d)$/.exec(value);
    if (clock !== null) return Number(clock[1]) * 60 + Number(clock[2]);
    const words = /^(\d+)h(?:\s*(\d+)m)?$/.exec(value);
    if (words !== null) return Number(words[1]) * 60 + Number(words[2] ?? 0);
  }
  return difference;
}

function cheapestRate(value: unknown): { fare?: string; amount?: number; currency?: string; available: boolean } {
  const rates = record(value, "rates");
  const candidates: Array<{ fare: string; amount: number; currency: string; available: boolean }> = [];

  let unpricedAvailable = false;
  function visit(node: unknown, path: string[], enabled = true): void {
    if (Array.isArray(node)) {
      node.forEach((child) => visit(child, path, enabled));
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const rate = node as RecordValue;
    const available = enabled && rate.available !== false;
    if (available && rate.available === true && Object.hasOwn(rate, 'price') && rate.price == null) unpricedAvailable = true;
    const amount = fareAmount(rate.price);
    if (amount !== null) {
      candidates.push({
        fare: typeof rate.product_family_id === "string" ? rate.product_family_id : path.at(-1) ?? "UNKNOWN",
        amount,
        currency: rate.currency === undefined ? "EUR" : fareCurrency(rate.currency),
        available,
      });
      return;
    }
    for (const [key, child] of Object.entries(rate)) visit(child, [...path, key], available);
  }

  visit(rates, []);
  const cheapest = candidates.sort((a, b) => Number(b.available) - Number(a.available) || a.amount - b.amount)[0];
  if (!cheapest?.available && unpricedAvailable) return { available: true };
  return cheapest === undefined ? { available: rates.available === true } : cheapest;
}

export function parseItabusJourneys(payload: unknown, input?: SearchInput): Journey[] {
  const root = record(payload, "response");
  const data = record(root.data, "data");
  const outbound = record(data.outbound, "data.outbound");
  if (!Array.isArray(outbound.routes)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Itabus routes are missing", 502);
  }

  return outbound.routes.map((raw, index) => {
    const route = record(raw, `routes[${index}]`);
    const origin = record(route.origin, `routes[${index}].origin`);
    const destination = record(route.destination, `routes[${index}].destination`);
    const departure = string(route.departure_timestamp, "departure_timestamp");
    const arrival = string(route.arrival_timestamp, "arrival_timestamp");
    const rate = cheapestRate(route.rates);
    return {
      provider: "itabus",
      tripId: typeof route.id === "string" ? route.id : string(route.service_name, "service_name"),
      origin: {
        id: string(origin.code, "origin.code"),
        name: string(origin.name, "origin.name"),
      },
      destination: {
        id: string(destination.code, "destination.code"),
        name: string(destination.name, "destination.name"),
      },
      departure,
      arrival,
      durationMinutes: durationMinutes(route.travel_duration, departure, arrival),
      available: route.available !== false && rate.available,
      price: rate.amount === undefined ? null : { amount: rate.amount, currency: rate.currency ?? "EUR" },
      ...(rate.fare === undefined ? {} : { fare: rate.fare }),
      bookingUrl: input === undefined ? "https://app.itabus.it/" : bookingUrl(input),
    };
  });
}

function parseStations(payload: unknown): Station[] {
  const root = record(payload, "response");
  if (!Array.isArray(root.data)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Itabus stations are missing", 502);
  }
  const rawStations = root.data.map((raw, index) => record(raw, `data[${index}]`));
  const names = new Map(rawStations.flatMap((station) =>
    typeof station.code === "string" && typeof station.name === "string" ? [[station.code, station.name] as const] : []
  ));

  return rawStations.map((station, index) => {
    const id = string(station.code, `data[${index}].code`);
    const name = string(station.name, `data[${index}].name`);
    const parent = typeof station.parent === "string" ? station.parent : undefined;
    return {
      provider: "itabus",
      id,
      name,
      city: parent === undefined ? name : names.get(parent) ?? name,
      source: "live",
      ...(parent === undefined ? {} : { parent }),
      synonyms: Array.isArray(station.synonyms)
        ? station.synonyms.filter((value): value is string => typeof value === "string")
        : [],
    };
  });
}

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("it").trim();
}

function matches(station: Station, value: string): boolean {
  const query = normalize(value);
  return [station.id, station.name, station.city, ...station.synonyms]
    .some((candidate) => normalize(candidate).includes(query));
}

function resolveStation(stations: Station[], value: string): Station {
  const query = normalize(value);
  const exact = stations.find((station) => normalize(station.id) === query)
    ?? stations.find((station) => station.parent === undefined && normalize(station.name) === query)
    ?? stations.find((station) => normalize(station.name) === query);
  if (exact !== undefined) return exact;
  const candidates = stations.filter((station) =>
    [station.id, station.name, station.city, ...station.synonyms]
      .some((candidate) => normalize(candidate) === query)
  );
  const physical = candidates.find((station) => station.parent !== undefined && /^[A-Z]{3}\d+$/.test(station.id));
  const city = candidates.find((station) => station.parent === undefined);
  if (city !== undefined) return city;
  if (physical !== undefined) return physical;
  throw new AppError("UNKNOWN_LOCATION", `Unknown Itabus location: ${value}`, 404);
}

function stopIds(requested: Station, stations: Station[]): Set<string> {
  const ids = new Set([requested.id]);
  if (requested.parent === undefined) {
    for (const station of stations) if (station.parent === requested.id) ids.add(station.id);
  }
  return ids;
}

export class ItabusProvider implements Provider {
  readonly id = "itabus";
  readonly status = "available";
  readonly statusReason = "Authorized live integration with timeout and in-memory cache";
  readonly #requests = new InFlight<unknown>();
  private readonly fetcher: Fetcher;
  private stationsCache?: { expiresAt: number; value: Station[] };
  private readonly journeysCache = new TtlCache<Journey[]>(journeyCacheMs);

  constructor(fetcher: Fetcher = fetch) {
    this.fetcher = fetcher;
  }

  async searchLocations(query: string, signal?: AbortSignal): Promise<Location[]> {
    return (await this.stations(signal)).filter((station) => matches(station, query))
      .map(({ parent: _parent, synonyms: _synonyms, ...location }) => location);
  }

  async searchJourneys(input: SearchInput, signal?: AbortSignal): Promise<Journey[]> {
    const stations = await this.stations(signal);
    let origin: Station;
    let destination: Station;
    try {
      origin = resolveStation(stations, input.origin);
    } catch (error) {
      if (error instanceof AppError && error.code === "UNKNOWN_LOCATION") {
        throw new AppError("UNKNOWN_LOCATION", `Unknown Itabus origin: ${input.origin}`, 404);
      }
      throw error;
    }
    try {
      destination = resolveStation(stations, input.destination);
    } catch (error) {
      if (error instanceof AppError && error.code === "UNKNOWN_LOCATION") {
        throw new AppError("UNKNOWN_LOCATION", `Unknown Itabus destination: ${input.destination}`, 404);
      }
      throw error;
    }

    const parameters = new URLSearchParams({
      origin: origin.id,
      destination: destination.id,
      datestart: input.date,
      adults: String(input.adults),
      children: String(input.children),
      membership: "false",
      code: "",
    });
    const url = `${baseUrl}/Api-Travels?${parameters}`;
    const cached = this.journeysCache.get(url);
    if (cached !== undefined) return cached;
    const journeys = parseItabusJourneys(await this.getJson(signal, url), { ...input, origin: origin.id, destination: destination.id })
      .filter(journey => romeDay(journey.departure) === input.date);
    const origins = stopIds(origin, stations), destinations = stopIds(destination, stations);
    if (journeys.some(journey => !origins.has(journey.origin.id) || !destinations.has(journey.destination.id))) {
      throw new AppError("INCOMPATIBLE_RESPONSE", "Itabus journey does not match the requested stops", 502);
    }
    signal?.throwIfAborted();
    const observed = observedJourneys(journeys);
    this.journeysCache.set(url, observed);
    return observed;
  }

  private async stations(signal?: AbortSignal): Promise<Station[]> {
    if (this.stationsCache !== undefined && this.stationsCache.expiresAt > Date.now()) {
      return this.stationsCache.value;
    }
    const value = parseStations(await this.getJson(signal, `${baseUrl}/Api-Stations`));
    this.stationsCache = { expiresAt: Date.now() + locationCacheMs, value };
    return value;
  }

  private async getJson(signal: AbortSignal | undefined, url: string): Promise<unknown> {
    return this.#requests.run(url, signal, shared => this.fetchJson(shared, url));
  }

  private async fetchJson(signal: AbortSignal | undefined, url: string): Promise<unknown> {
    try {
      const response = await this.fetcher(url, {
        headers: { accept: "application/json", "user-agent": "italian-travel-search/0.1" },
        signal: requestSignal(signal, timeoutMs),
      });
      if (!response.ok) await discardBody(response);
      if (response.status === 429) throw new AppError("RATE_LIMITED", "Itabus rate limit exceeded", 429);
      if (!response.ok) throw new AppError("PROVIDER_UNAVAILABLE", `Itabus responded with HTTP ${response.status}`, 503);
      return await responseJson(response, "Itabus");
    } catch (error) {
      if (error instanceof AppError) throw error;
      checkTimeout(error);
      throw new AppError("PROVIDER_UNAVAILABLE", "Itabus request failed", 503);
    }
  }
}
