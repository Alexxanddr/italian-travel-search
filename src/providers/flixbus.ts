import { AppError, type Journey, type Location, type SearchInput } from "../domain.ts";
import { observedJourneys, type Provider } from "./provider.ts";
import { InFlight, TtlCache } from "../cache.ts";
import { romeDay } from "../time.ts";
import { checkTimeout, discardBody, requestSignal, responseJson } from "../upstream.ts";
import { euroFare } from "../fares.ts";

const apiBaseUrl = "https://global.api.flixbus.com";
const timeoutMs = 5_000;
const locationCacheMs = 60 * 60_000;
const journeyCacheMs = 60_000;

type Fetcher = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type RecordValue = Record<string, unknown>;
type City = { id: string; name: string; country: string; bookable: boolean };

function record(value: unknown, field: string): RecordValue {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AppError("INCOMPATIBLE_RESPONSE", `FlixBus field ${field} is invalid`, 502);
  return value as RecordValue;
}

function string(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length === 0) throw new AppError("INCOMPATIBLE_RESPONSE", `FlixBus field ${field} is invalid`, 502);
  return value;
}

function normalize(value: string): string {
  return value.normalize("NFKD").replace(/\p{Diacritic}/gu, "").toLocaleLowerCase("it").trim();
}

function parseCities(payload: unknown): City[] {
  if (!Array.isArray(payload)) throw new AppError("INCOMPATIBLE_RESPONSE", "FlixBus cities are missing", 502);
  return payload.map((value, index) => {
    const city = record(value, `cities[${index}]`);
    return {
      id: string(city.id, `cities[${index}].id`),
      name: string(city.name, `cities[${index}].name`),
      country: typeof city.country === "string" ? city.country : "",
      bookable: city.is_flixbus_city === true,
    };
  });
}

export function parseFlixBusJourneys(payload: unknown, input: SearchInput, origin: City, destination: City): Journey[] {
  const root = record(payload, "response");
  if (!Array.isArray(root.trips)) throw new AppError("INCOMPATIBLE_RESPONSE", "FlixBus trips are missing", 502);
  const stations = root.stations === undefined ? {} : record(root.stations, "stations");
  const feeRequired = root.platform_fee_in_price_required === true;
  const journeys: Journey[] = [];
  for (const [tripIndex, rawTrip] of root.trips.entries()) {
    const trip = record(rawTrip, `trips[${tripIndex}]`);
    const results = record(trip.results, `trips[${tripIndex}].results`);
    for (const [resultId, rawResult] of Object.entries(results)) {
      const result = record(rawResult, `trips[${tripIndex}].results.${resultId}`);
      const departure = record(result.departure, "departure");
      const arrival = record(result.arrival, "arrival");
      const departureTime = string(departure.date, "departure.date");
      const arrivalTime = string(arrival.date, "arrival.date");
      const departureTimestamp = Date.parse(departureTime);
      const arrivalTimestamp = Date.parse(arrivalTime);
      if (!Number.isFinite(departureTimestamp) || !Number.isFinite(arrivalTimestamp) || arrivalTimestamp < departureTimestamp) {
        throw new AppError("INCOMPATIBLE_RESPONSE", "FlixBus journey timestamps are invalid", 502);
      }
      const localDay = romeDay(departureTime);
      if (localDay !== input.date) continue;
      const duration = record(result.duration, "duration");
      const durationMinutes = Number(duration.hours) * 60 + Number(duration.minutes ?? 0);
      if (!Number.isFinite(durationMinutes) || durationMinutes < 0) throw new AppError("INCOMPATIBLE_RESPONSE", "FlixBus journey duration is invalid", 502);
      const price = record(result.price ?? {}, "price");
      const departureStationId = typeof departure.station_id === "string" ? departure.station_id : "";
      const arrivalStationId = typeof arrival.station_id === "string" ? arrival.station_id : "";
      const stationName = (id: string, fallback: string) => {
        const station = stations[id];
        return typeof station === "object" && station !== null && typeof (station as RecordValue).name === "string"
          ? (station as RecordValue).name as string : fallback;
      };
      journeys.push({
        provider: "flixbus",
        tripId: typeof result.uid === "string" ? result.uid : resultId,
        origin: { id: departureStationId || origin.id, name: stationName(departureStationId, origin.name) },
        destination: { id: arrivalStationId || destination.id, name: stationName(arrivalStationId, destination.name) },
        departure: departureTime,
        arrival: arrivalTime,
        durationMinutes,
        available: result.status === "available",
        price: euroFare(feeRequired ? price.total_with_platform_fee : price.total, price.currency),
        bookingUrl: bookingUrl(origin.id, destination.id, input),
      });
    }
  }
  return journeys.sort((left, right) => Date.parse(left.departure) - Date.parse(right.departure));
}

function bookingUrl(origin: string, destination: string, input: SearchInput): string {
  const date = input.date.split("-").reverse().join(".");
  const params = new URLSearchParams({ departureCity: origin, arrivalCity: destination, rideDate: date, adult: String(input.adults), currency: "EUR" });
  if (input.children > 0) params.set("children", String(input.children));
  return `https://shop.flixbus.it/search?${params}`;
}

export class FlixBusProvider implements Provider {
  readonly id = "flixbus";
  readonly status = "available";
  readonly statusReason = "Authorized anonymous live integration with timeout and in-memory cache";
  readonly #requests = new InFlight<unknown>();
  private readonly fetcher: Fetcher;
  private readonly citiesCache = new TtlCache<City[]>(locationCacheMs);
  private readonly journeysCache = new TtlCache<Journey[]>(journeyCacheMs);

  constructor(fetcher: Fetcher = fetch) { this.fetcher = fetcher; }

  async searchLocations(query: string, signal?: AbortSignal): Promise<Location[]> {
    const cities = (await this.cities(query, signal)).filter((city) => city.bookable);
    return cities.map((city) => ({ provider: this.id, id: city.id, name: city.name, city: city.name, source: "live" }));
  }

  async searchJourneys(input: SearchInput, signal?: AbortSignal): Promise<Journey[]> {
    const [origins, destinations] = await Promise.all([this.cities(input.origin, signal), this.cities(input.destination, signal)]);
    const origin = this.resolve(origins, input.origin, "origin");
    const destination = this.resolve(destinations, input.destination, "destination");
    const params = new URLSearchParams({ from_city_id: origin.id, to_city_id: destination.id, departure_date: input.date.split("-").reverse().join("."), products: JSON.stringify({ adult: input.adults, ...(input.children > 0 ? { children: input.children } : {}) }), currency: "EUR", locale: "it_IT", search_by: "cities", include_after_midnight_rides: "0" });
    const url = `${apiBaseUrl}/search/service/v4/search?${params}`;
    const cached = this.journeysCache.get(url);
    if (cached !== undefined) return cached;
    const journeys = parseFlixBusJourneys(await this.getJson(signal, url), input, origin, destination);
    signal?.throwIfAborted();
    const observed = observedJourneys(journeys);
    this.journeysCache.set(url, observed);
    return observed;
  }

  private async cities(query: string, signal?: AbortSignal): Promise<City[]> {
    const cacheKey = normalize(query);
    const cached = this.citiesCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const value = parseCities(await this.getJson(signal, `${apiBaseUrl}/search/autocomplete/cities?q=${encodeURIComponent(query)}&lang=it`));
    for (const city of value) this.citiesCache.set(city.id, [city]);
    this.citiesCache.set(cacheKey, value);
    return value;
  }

  private resolve(cities: City[], value: string, kind: "origin" | "destination"): City {
    const expected = normalize(value);
    const matches = cities.filter((city) => city.bookable && (city.id === value || normalize(city.name) === expected));
    if (matches.length !== 1) throw new AppError("UNKNOWN_LOCATION", `Unknown or ambiguous FlixBus ${kind}: ${value}`, 404);
    return matches[0];
  }

  private async getJson(signal: AbortSignal | undefined, url: string): Promise<unknown> {
    return this.#requests.run(url, signal, shared => this.fetchJson(shared, url));
  }

  private async fetchJson(signal: AbortSignal | undefined, url: string): Promise<unknown> {
    try {
      const response = await this.fetcher(url, { headers: { accept: "application/json", "user-agent": "italian-travel-search/0.1" }, signal: requestSignal(signal, timeoutMs) });
      if (!response.ok) await discardBody(response);
      if (response.status === 429) throw new AppError("RATE_LIMITED", "FlixBus rate limit exceeded", 429);
      if (!response.ok) throw new AppError("PROVIDER_UNAVAILABLE", `FlixBus responded with HTTP ${response.status}`, 503);
      return await responseJson(response, "FlixBus");
    } catch (error) {
      if (error instanceof AppError) throw error;
      checkTimeout(error);
      throw new AppError("PROVIDER_UNAVAILABLE", "FlixBus request failed", 503);
    }
  }
}
