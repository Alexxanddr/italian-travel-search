import { AppError, type Journey, type Location, type SearchInput } from "../domain.ts";
import { observedJourneys, type Provider } from "./provider.ts";
import { InFlight, TtlCache } from "../cache.ts";
import { romeDay } from "../time.ts";
import { checkTimeout, discardBody, requestSignal, responseJson } from "../upstream.ts";
import { euroFare } from "../fares.ts";

const timeoutMs = 5_000;
const locationCacheMs = 60 * 60_000;
const journeyCacheMs = 60_000;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type RecordValue = Record<string, unknown>;
type Locality = Location & { names: string[] };
type Stop = { id: string; name: string; address?: string };
type ProviderConfig = {
  id: "salemi" | "federico" | "marinobus";
  tenant: "salemi" | "autolineefederico" | "marinobus";
  baseUrl: string;
  bookingUrl: string;
};

function record(value: unknown, field: string, provider: string): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} field ${field} is invalid`, 502);
  }
  return value as RecordValue;
}

function string(value: unknown, field: string, provider: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} field ${field} is invalid`, 502);
  }
  return value;
}

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("it").trim();
}

function parseLocalities(payload: unknown, provider: string): Locality[] {
  if (!Array.isArray(payload)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} localities are missing`, 502);
  }
  return payload.map((raw, index) => {
    const locality = record(raw, `localities[${index}]`, provider);
    const id = string(locality.id, `localities[${index}].id`, provider);
    const name = string(locality.description, `localities[${index}].description`, provider);
    const names = Array.isArray(locality.names)
      ? locality.names.flatMap((value) => {
        const translated = typeof value === "object" && value !== null ? (value as RecordValue).name : undefined;
        return typeof translated === "string" ? [translated] : [];
      })
      : [];
    return { provider, id, name, city: name, source: "live", names };
  });
}

function matches(locality: Locality, query: string, partial: boolean): boolean {
  const expected = normalize(query);
  return [locality.id, locality.name, ...locality.names].some((candidate) => {
    const actual = normalize(candidate);
    return partial ? actual.includes(expected) : actual === expected;
  });
}

function resolveLocality(localities: Locality[], value: string, kind: "origin" | "destination", provider: string): Locality {
  const locality = localities.find((candidate) => matches(candidate, value, false));
  if (locality === undefined) {
    throw new AppError("UNKNOWN_LOCATION", `Unknown ${provider} ${kind}: ${value}`, 404);
  }
  return locality;
}

function bookingSearchUrl(baseUrl: string, origin: Locality, destination: Locality, input: SearchInput): string {
  const compactDate = input.date.replaceAll("-", "").slice(2);
  if (!/^\d{6}$/.test(compactDate)) return baseUrl;
  return `${baseUrl}it/from/${encodeURIComponent(origin.name)}/${compactDate}/to/${encodeURIComponent(destination.name)}/?adulti=${input.adults}`;
}

export function parseAlbatrossJourneys(
  payload: unknown,
  provider: string,
  origin: Locality,
  destination: Locality,
  bookingUrl: string,
  stops: ReadonlyMap<string, Stop> = new Map(),
): Journey[] {
  if (!Array.isArray(payload)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} journeys are missing`, 502);
  }
  return payload.map((raw, index) => {
    const solution = record(raw, `journeys[${index}]`, provider);
    if (!Array.isArray(solution.trips) || solution.trips.length === 0) {
      throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} journey trips are missing`, 502);
    }
    const trips = solution.trips.map((value, tripIndex) => record(value, `journeys[${index}].trips[${tripIndex}]`, provider));
    const first = trips[0];
    const last = trips.at(-1) ?? first;
    const departure = string(first.departureDateTime, "departureDateTime", provider);
    const arrival = string(last.arrivalDateTime, "arrivalDateTime", provider);
    const durationMinutes = (Date.parse(arrival) - Date.parse(departure)) / 60_000;
    if (!Number.isFinite(durationMinutes) || durationMinutes < 0) {
      throw new AppError("INCOMPATIBLE_RESPONSE", `${provider} journey duration is invalid`, 502);
    }
    const tripIds = trips.map((trip, tripIndex) => {
      const tripData = record(trip.trip, `journeys[${index}].trips[${tripIndex}].trip`, provider);
      return string(tripData.tripId, "tripId", provider);
    });
    return {
      provider,
      tripId: tripIds.join("+"),
      origin: endpoint(first.departureStopId, origin),
      destination: endpoint(last.arrivalStopId, destination),
      departure,
      arrival,
      durationMinutes,
      available: trips.every((trip) => {
        const tripData = record(trip.trip, "trip", provider);
        return trip.excludedRoute !== true && trip.excludedTrip !== true && tripData.blocked !== true && tripData.canceled !== true;
      }),
      price: euroFare(solution.calculatedPrice, solution.currency),
      bookingUrl,
    };
  });
  function endpoint(value: unknown, locality: Locality) {
    const id = string(value, "stopId", provider), stop = stops.get(id);
    return stop === undefined ? { id, name: locality.name } : { ...stop, city: locality.name };
  }
}

export class AlbatrossProvider implements Provider {
  readonly id: string;
  readonly status = "available";
  readonly statusReason = "Authorized anonymous live integration with timeout and in-memory cache";
  private readonly config: ProviderConfig;
  readonly #requests = new InFlight<unknown>();
  private readonly fetcher: Fetcher;
  private localitiesCache?: { expiresAt: number; value: Locality[] };
  private childFareCache?: { expiresAt: number; id: string };
  private stopsCache?: { expiresAt: number; value: ReadonlyMap<string, Stop> };
  private readonly destinationsCache = new TtlCache<Locality[]>(locationCacheMs);
  private readonly journeysCache = new TtlCache<Journey[]>(journeyCacheMs);

  constructor(config: ProviderConfig, fetcher: Fetcher = fetch) {
    this.config = config;
    this.fetcher = fetcher;
    this.id = config.id;
  }

  async searchLocations(query: string, signal?: AbortSignal): Promise<Location[]> {
    return (await this.localities(signal)).filter((locality) => matches(locality, query, true))
      .map(({ names: _names, ...location }) => location);
  }

  async searchJourneys(input: SearchInput, signal?: AbortSignal): Promise<Journey[]> {
    const origin = resolveLocality(await this.localities(signal), input.origin, "origin", this.id);
    const destination = resolveLocality(await this.destinations(origin.id, signal), input.destination, "destination", this.id);
    const passengers = await this.passengers(input.adults, input.children, signal);
    const parameters = new URLSearchParams({
      channel: "1",
      reservationId: "",
      inStaging: "false",
      isReturn: "false",
      excludeExternals: "false",
      partial: "false",
      caller: "",
      changeDate: "false",
      locale: "it",
      coupon: "",
      useReservedSeats: "false",
      saleGroupId: "",
    });
    const url = `${this.config.baseUrl}search/s/${origin.id}/${destination.id}/${input.date}/${input.date}?${parameters}`;
    const key = `${url}:${JSON.stringify(passengers)}`;
    const cached = this.journeysCache.get(key);
    if (cached !== undefined) return cached;
    const payload = await this.getJson(signal, url, { method: "POST", body: JSON.stringify(passengers) });
    const observedAt = new Date().toISOString();
    const journeys = parseAlbatrossJourneys(
      payload,
      this.id,
      origin,
      destination,
      bookingSearchUrl(this.config.bookingUrl, origin, destination, input),
      // Stop labels are optional metadata; failure must not erase priced journeys.
      await this.stops(signal).catch(() => new Map<string, Stop>()),
    ).filter(journey => romeDay(journey.departure) === input.date);
    signal?.throwIfAborted();
    const observed = observedJourneys(journeys, observedAt);
    this.journeysCache.set(key, observed);
    return observed;
  }

  private async localities(signal?: AbortSignal): Promise<Locality[]> {
    if (this.localitiesCache !== undefined && this.localitiesCache.expiresAt > Date.now()) return this.localitiesCache.value;
    const value = parseLocalities(
      await this.getJson(signal, `${this.config.baseUrl}locations/from?arrival=&saleGroupId=`),
      this.id,
    );
    this.localitiesCache = { expiresAt: Date.now() + locationCacheMs, value };
    return value;
  }

  private async stops(signal?: AbortSignal): Promise<ReadonlyMap<string, Stop>> {
    if (this.stopsCache !== undefined && this.stopsCache.expiresAt > Date.now()) return this.stopsCache.value;
    const payload = await this.getJson(signal, `${this.config.baseUrl}locations/stopsFrom?saleGroupId=`);
    if (!Array.isArray(payload)) throw new AppError("INCOMPATIBLE_RESPONSE", `${this.id} stops are missing`, 502);
    const value = new Map(payload.map((raw) => {
      const stop = record(raw, "stop", this.id), id = string(stop.id, "stop.id", this.id);
      const name = string(stop.shortDescription || stop.description, "stop.description", this.id);
      if (stop.address !== undefined && stop.address !== null && typeof stop.address !== "string") throw new AppError("INCOMPATIBLE_RESPONSE", `${this.id} stop address is invalid`, 502);
      return [id, { id, name, ...(typeof stop.address === "string" && stop.address.trim() !== "" ? { address: stop.address } : {}) }] as const;
    }));
    this.stopsCache = { expiresAt: Date.now() + locationCacheMs, value };
    return value;
  }

  private async destinations(originId: string, signal?: AbortSignal): Promise<Locality[]> {
    const cached = this.destinationsCache.get(originId);
    if (cached !== undefined) return cached;
    const value = parseLocalities(
      await this.getJson(signal, `${this.config.baseUrl}locations/to?departure=${encodeURIComponent(originId)}&saleGroupId=`),
      this.id,
    );
    this.destinationsCache.set(originId, value);
    return value;
  }

  private async passengers(adults: number, children: number, signal?: AbortSignal): Promise<Array<{ fId: string | null; extra: {}; subGroupId: number }>> {
    const childFareId = children > 0 ? await this.childFare(signal) : null;
    return [
      ...Array.from({ length: adults }, (_, subGroupId) => ({ fId: null, extra: {}, subGroupId })),
      ...Array.from({ length: children }, (_, index) => ({ fId: childFareId, extra: {}, subGroupId: adults + index })),
    ];
  }

  private async childFare(signal?: AbortSignal): Promise<string> {
    if (this.childFareCache && this.childFareCache.expiresAt > Date.now()) return this.childFareCache.id;
    const categories = await this.getJson(signal, `${this.config.baseUrl}fareCategories`);
    if (!Array.isArray(categories)) throw new AppError("INCOMPATIBLE_RESPONSE", "Missing fare categories", 502);
    for (const raw of categories) {
      const row = record(raw, "fare category", this.id);
      if (row.enabled === true && row.type === 0 && typeof row.description === "string" && /bambin|ridotto\s*0-/i.test(row.description)
          && typeof row.id === "string" && row.id.trim()) {
        this.childFareCache = { expiresAt: Date.now() + locationCacheMs, id: row.id };
        return row.id;
      }
    }
    throw new AppError("INCOMPATIBLE_RESPONSE", `${this.id} child fare category is missing`, 502);
  }

  private async getJson(signal: AbortSignal | undefined, url: string, init: RequestInit = {}): Promise<unknown> {
    return this.#requests.run(JSON.stringify([url, init.method, init.body]), signal, shared => this.fetchJson(shared, url, init));
  }

  private async fetchJson(signal: AbortSignal | undefined, url: string, init: RequestInit = {}): Promise<unknown> {
    try {
      const response = await this.fetcher(url, {
        ...init,
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "albatross-tenant": this.config.tenant,
          "user-agent": "italian-travel-search/0.1",
        },
        signal: requestSignal(signal, timeoutMs),
      });
      if (!response.ok) await discardBody(response);
      if (response.status === 429) throw new AppError("RATE_LIMITED", `${this.id} rate limit exceeded`, 429);
      if (!response.ok) throw new AppError("PROVIDER_UNAVAILABLE", `${this.id} responded with HTTP ${response.status}`, 503);
      return await responseJson(response, this.id);
    } catch (error) {
      if (error instanceof AppError) throw error;
      checkTimeout(error);
      throw new AppError("PROVIDER_UNAVAILABLE", `${this.id} request failed`, 503);
    }
  }
}

export class SalemiProvider extends AlbatrossProvider {
  constructor(fetcher: Fetcher = fetch) {
    super({
      id: "salemi",
      tenant: "salemi",
      baseUrl: "https://api.autoservizisalemi.it/",
      bookingUrl: "https://booking.autoservizisalemi.it/",
    }, fetcher);
  }
}

export class FedericoProvider extends AlbatrossProvider {
  constructor(fetcher: Fetcher = fetch) {
    super({
      id: "federico",
      tenant: "autolineefederico",
      baseUrl: "https://api.autolineefederico.it/",
      bookingUrl: "https://booking.autolineefederico.it/",
    }, fetcher);
  }
}

export class MarinoBusProvider extends AlbatrossProvider {
  constructor(fetcher: Fetcher = fetch) {
    super({
      id: "marinobus",
      tenant: "marinobus",
      baseUrl: "https://api.marinobus.it/",
      bookingUrl: "https://booking.marinobus.it/",
    }, fetcher);
  }
}
