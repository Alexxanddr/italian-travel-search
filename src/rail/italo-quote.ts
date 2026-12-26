import { setTimeout as delay } from "node:timers/promises";
import { stationMatches } from "../station-names.ts";
import { randomBytes } from "node:crypto";
import { AppError, type Location, type RailSearchInput } from "../domain.ts";
import { offsetRomeDateTime } from "./time.ts";
import type { RailQuote, RailQuoteProvider } from "./provider.ts";
import { InFlight, TtlCache } from "../cache.ts";
import { romeDay } from "../time.ts";
import { checkTimeout, discardBody, requestSignal, responseJson } from "../upstream.ts";
import { euroFare, fareAmount } from "../fares.ts";

const api = "https://api-biglietti.italotreno.com/api/v1/";

export class ItaloQuoteProvider implements RailQuoteProvider {
  readonly id = "italo" as const;
  readonly #fetch: typeof fetch;
  readonly #quotes = new InFlight<RailQuote[]>();
  readonly #catalog = new InFlight<Location[]>();
  readonly #cache = new TtlCache<RailQuote[]>(60_000);
  readonly #locations = new TtlCache<Location[]>(3_600_000);
  constructor(fetcher: typeof fetch = fetch) { this.#fetch = fetcher; }

  async searchLocations(query: string, signal?: AbortSignal): Promise<Location[]> {
    const locations = this.#locations.get("stations") ?? await this.#catalog.run("stations", signal, shared => this.loadCatalog(shared));
    const needle = query.toLocaleLowerCase("it");
    return locations.filter(location => [location.id, location.name].some(value => value.toLocaleLowerCase("it").includes(needle)));
  }

  private async loadCatalog(signal: AbortSignal): Promise<Location[]> {
    const stations = object(await this.request(`${api}stations/list`, { signal, method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ culture: "it-IT" }) }));
    const observedAt = new Date().toISOString();
    const locations = Object.entries(stations).flatMap(([id, raw]) => {
      const station = object(raw), name = requiredString(station.name);
      return station.isDisabled === true ? []
        : [{ provider: this.id, id: `IT::StopPlace:${id}`, name, city: name, source: "live" as const, observedAt }];
    });
    this.#locations.set("stations", locations);
    return locations;
  }

  async searchQuotes(input: RailSearchInput, signal?: AbortSignal): Promise<RailQuote[]> {
    const key = JSON.stringify(input), cached = this.#cache.get(key);
    if (cached !== undefined) return cached;
    return this.#quotes.run(key, signal, shared => this.loadQuotes(input, key, shared));
  }

  private async loadQuotes(input: RailSearchInput, key: string, signal: AbortSignal): Promise<RailQuote[]> {
    const workingId = randomBytes(12).toString("base64url").slice(0, 15);
    const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json", "X-BIG-working-session-id": workingId };
    let bookingId: string | undefined;
    try {
      const login = await this.raw("https://biglietti.italotreno.com/api/login", { signal, method: "POST", headers: { accept: "application/json", "content-type": "application/json", "X-Anonymous-User": "true" }, body: JSON.stringify({ isAnonymous: true, workingId }) });
      const token = /(?:^|,)\s*BIGSessionToken=([^;]+)/.exec(login.headers.get("set-cookie") ?? "")?.[1];
      if (token) headers.authorization = 'Bearer ' + token;
      await responseJson(login, "Italo anonymous login");
      if (!token) throw new AppError("QUOTE_UNAVAILABLE", "Italo anonymous session token was not returned", 503);
      const stations = object(await this.request(`${api}stations/list`, { signal, method: "POST", headers, body: JSON.stringify({ culture: "it-IT" }) }));
      const origin = stationId(input.origin, stations), destination = stationId(input.destination, stations);
      const operation = object(await this.request(`${api}booking`, { signal, method: "POST", headers, body: JSON.stringify({ isRoundTrip: false, departureStation: origin, arrivalStation: destination, departureDate: input.date, culture: "it-IT", showPrivateOffers: false, showBestPrices: true, adultPassengers: input.adults, youngPassengers: 0, childPassengers: input.children, seniorPassengers: 0, hasPet: false, promoCode: "", promocodeAlias: "", employeeOffer: null, passengersAges: null, portalType: "B2C" }) }));
      const operationId = requiredString(operation.operationId), pollAfter = Math.max(0, Math.min(optionalNumber(operation.pollAfter) ?? 500, 2_000));
      const deadline = Date.now() + Math.max(0, Math.min(optionalNumber(operation.operationTimeout) ?? 20_000, 20_000));
      let result: Record<string, unknown> | undefined;
      for (let attempt = 0; attempt < 20 && Date.now() < deadline; attempt += 1) {
        if (pollAfter > 0) await delay(Math.min(pollAfter, Math.max(0, deadline - Date.now())), undefined, { signal });
        if (Date.now() >= deadline) break;
        const response = await this.raw(`${api}booking/status/${encodeURIComponent(operationId)}`, { headers, signal: requestSignal(signal, Math.max(1, deadline - Date.now())) }, true);
        if (response.status === 202) { await discardBody(response); continue; }
        if (response.status >= 500) continue;
        result = object(await responseJson(response, "Italo quote"));
        break;
      }
      if (result === undefined) throw new AppError("QUOTE_UNAVAILABLE", "Italo quote operation timed out", 503);
      bookingId = optionalString(result.bookingId);
      const quotes = parseQuotes(result, { id: origin, name: requiredString(object(stations[origin]).name) }, { id: destination, name: requiredString(object(stations[destination]).name) }, stations, input.adults + input.children)
        .filter(quote => romeDay(quote.departure) === input.date);
      signal?.throwIfAborted();
      this.#cache.set(key, quotes);
      return quotes;
    } finally {
      if (headers.authorization) await Promise.allSettled([
        ...(bookingId === undefined ? [] : [this.raw(`${api}booking/${encodeURIComponent(bookingId)}`, { method: "DELETE", headers, body: "{}" }).then(discardBody)]),
        this.raw(`${api}working-sessions`, { method: "DELETE", headers }).then(discardBody),
      ]);
    }
  }

  private async request(url: string, init: RequestInit): Promise<unknown> { return responseJson(await this.raw(url, init), "Italo quote"); }
  private async raw(url: string, init: RequestInit, allowServerError = false): Promise<Response> {
    let response: Response;
    const signal = requestSignal(init.signal, 8_000);
    try { response = await this.#fetch(url, { ...init, signal }); }
    catch (error) { checkTimeout(error); throw new AppError("QUOTE_UNAVAILABLE", "Italo quote request failed", 503); }
    if (!response.ok) await discardBody(response);
    if (response.status === 429) throw new AppError("RATE_LIMITED", "Italo quote rate limit reached", 429);
    if (!response.ok && response.status !== 202 && !(allowServerError && response.status >= 500)) throw new AppError("QUOTE_UNAVAILABLE", `Italo quote returned HTTP ${response.status}`, 503);
    return response;
  }
}

function stationId(value: string, stations: Record<string, unknown>) {
  const code = /(?:^|:)StopPlace:([^:]+)$/.exec(value)?.[1] ?? value;
  if (Object.hasOwn(stations, code) && object(stations[code]).isDisabled !== true) return code;
  const matches = stationMatches(Object.entries(stations).flatMap(([id, raw]) => {
    const station = object(raw);
    return station.isDisabled === true ? [] : [{ id, name: requiredString(station.name) }];
  }), value);
  if (matches.length !== 1) throw new AppError(matches.length > 1 ? "AMBIGUOUS_LOCATION" : "UNKNOWN_LOCATION", `Italo location ${value} was not resolved exactly`, 400);
  return matches[0].id;
}

type Endpoint = { id: string; name: string };

function groupCity(name: string) {
  return /^(.+?)\s+\(Tutte\)$/i.exec(name)?.[1]?.toLocaleLowerCase("it");
}

function matchesEndpoint(requested: Endpoint, actual: Endpoint) {
  if (actual.id === requested.id) return true;
  const city = groupCity(requested.name);
  return city !== undefined && actual.name.toLocaleLowerCase("it").startsWith(city + " ");
}

function parseQuotes(result: Record<string, unknown>, origin: Endpoint, destination: Endpoint, stations: Record<string, unknown>, passengerCount: number): RailQuote[] {
  const observedAt = new Date().toISOString();
  const trip = array(result.trips).map(object).find((value) => value.direction === "forward");
  if (trip === undefined) return [];
  return array(trip.travelSolutions).flatMap((entry) => {
    const journeys = array(object(entry).journeys).map(object);
    const direct = journeys.length === 1 && journeys[0]?.serviceProvider === "ITALO";
    const partnerConnection = journeys.length === 2 && journeys[0]?.serviceProvider === "ITALO" && journeys[1]?.serviceProvider === "TRENITALIA";
    if (!direct && !partnerConnection) throw new AppError("INCOMPATIBLE_RESPONSE", "Unsupported Italo journey structure", 502);
    const parts = journeys.map((journey, index) => {
      const segments = array(journey.segments).map(object);
      if (segments.length !== 1) throw new AppError("INCOMPATIBLE_RESPONSE", "Unsupported Italo connection structure", 502);
      const segment = segments[0]!, trainNumber = requiredString(segment.trainNumber);
      const departure = offsetRomeDateTime(requiredString(segment.std)), arrival = offsetRomeDateTime(requiredString(segment.sta));
      if (!Number.isFinite(Date.parse(departure)) || !Number.isFinite(Date.parse(arrival)) || Date.parse(arrival) < Date.parse(departure)) {
        throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid Italo connection timing", 502);
      }
      const endpoint = (field: "departureStation" | "arrivalStation") => {
        const id = requiredString(segment[field] ?? journey[field]);
        if (!Object.hasOwn(stations, id)) throw new AppError("INCOMPATIBLE_RESPONSE", "Unknown Italo connection station", 502);
        return { id, name: requiredString(object(stations[id]).name) };
      };
      const priced = array(segment.fares).map(object).flatMap((fare) => {
        const passengers = array(fare.paxFares).map(object);
        const seats = fare.availableCount ?? 0;
        if (typeof seats !== "number" || !Number.isSafeInteger(seats) || seats < 0) {
          throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid Italo availability", 502);
        }
        const amounts = passengers.map(pax => euroFare(pax.fullPaxDiscountPrice, pax.currency ?? fare.currency));
        if (seats < passengerCount || amounts.length !== passengerCount || amounts.some(price => price === null)) return [];
        const total = amounts.reduce((sum, price) => sum + price!.amount, 0);
        return [{ total, fare }];
      }).sort((left, right) => left.total - right.total)[0];
      return { priced, leg: { operator: index === 0 ? "italo" as const : "trenitalia" as const, trainNumber,
        origin: endpoint("departureStation"), destination: endpoint("arrivalStation"), departure, arrival } };
    });
    const first = parts[0]!, last = parts.at(-1)!;
    if (!matchesEndpoint(origin, first.leg.origin) || !matchesEndpoint(destination, last.leg.destination)) {
      throw new AppError("INCOMPATIBLE_RESPONSE", "Italo solution does not match the requested stations", 502);
    }
    for (let index = 1; index < parts.length; index += 1) {
      const previous = parts[index - 1]!.leg, next = parts[index]!.leg;
      if (previous.destination.id !== next.origin.id || Date.parse(next.departure) < Date.parse(previous.arrival)) {
        throw new AppError("INCOMPATIBLE_RESPONSE", "Disconnected Italo connection", 502);
      }
    }
    const available = parts.every(({ priced }) => priced !== undefined);
    return [{ trainNumbers: parts.map(({ leg }) => leg.trainNumber), departure: first.leg.departure, arrival: last.leg.arrival, available,
      price: !available ? null : { amount: fareAmount(Math.round(parts.reduce((sum, { priced }) => sum + priced!.total, 0) * 100) / 100)!, currency: "EUR",
        ...(direct ? { fareName: optionalString(first.priced!.fare.offerType), travelClass: optionalString(first.priced!.fare.productClass) } : {}),
        observedAt, source: partnerConnection ? "Italo booking quote including Trenitalia connection" : "Italo booking quote" },
      observedAt, source: "Italo booking search", legs: parts.map(({ leg }) => leg) }];
  });
}
function object(value: unknown): Record<string, unknown> { if (typeof value !== "object" || value === null || Array.isArray(value)) throw new AppError("INCOMPATIBLE_RESPONSE", "Incompatible Italo quote response", 502); return value as Record<string, unknown>; }
function array(value: unknown): unknown[] { if (!Array.isArray(value)) throw new AppError("INCOMPATIBLE_RESPONSE", "Incompatible Italo quote response", 502); return value; }
function optionalString(value: unknown) { return typeof value === "string" || typeof value === "number" ? String(value) : undefined; }
function requiredString(value: unknown) { const result = optionalString(value); if (result === undefined) throw new AppError("INCOMPATIBLE_RESPONSE", "Missing Italo quote field", 502); return result; }
function optionalNumber(value: unknown) { if (value === undefined || value === null || value === "") return undefined; const result = Number(value); if (!Number.isFinite(result)) throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid Italo quote number", 502); return result; }
