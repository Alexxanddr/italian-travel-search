import assert from "node:assert/strict";
import test from "node:test";

import { createApp } from "../src/app.ts";
import type { Provider } from "../src/providers/provider.ts";
import { LiveRailProvider } from "../src/rail/booking.ts";
import type { RailLiveProvider, RailQuoteProvider, RailProvider } from "../src/rail/provider.ts";

const provider: Provider = {
  id: "itabus",
  status: "available",
  searchLocations: async (query) => query === "Roma" ? [{
    provider: "itabus",
    id: "ROM1",
    name: "Roma (Tiburtina Terminal Bus)",
    city: "Roma",
    source: "live",
  }] : [],
  searchJourneys: async () => [],
};

test("serves health and validates journey input", async () => {
  const app = createApp([provider]);

  const health = await app(new Request("http://localhost/health"));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const invalid = await app(new Request("http://localhost/journeys?origin=Roma&destination=Milano&date=bad"));
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), {
    error: { code: "INVALID_INPUT", message: "date must be a real date on or after today in Europe/Rome, in YYYY-MM-DD format" },
  });
});

test("finds Itabus locations", async () => {
  const app = createApp([provider]);

  const response = await app(new Request("http://localhost/locations?query=Roma&provider=itabus"));
  assert.equal(response.status, 200);
  const body = (await response.json()) as { locations: Array<{ id: string }> };
  assert.equal(body.locations[0]?.id, "ROM1");
});

test("enables every live provider by default", async () => {
  const app = createApp();

  const response = await app(new Request("http://localhost/providers"));
  assert.equal(response.status, 200);
  assert.deepEqual(
    ((await response.json()) as { providers: Array<{ id: string; status: string }> }).providers
      .map(({ id, status }) => ({ id, status })),
    [
      { id: "itabus", status: "available" },
      { id: "salemi", status: "available" },
      { id: "federico", status: "available" },
      { id: "marinobus", status: "available" },
    { id: "flixbus", status: "available" },
    ],
  );
});

test("lists train providers and configured price/live capabilities separately from buses", async () => {
  const rail: RailProvider = { id: "italo", searchLocations: async () => [], searchJourneys: async () => [] };
  const live: RailLiveProvider = { id: "italo", getTrainStatus: async () => { throw new Error("unused"); }, getStationBoard: async () => { throw new Error("unused"); } };
  const app = createApp([provider], [rail], [live]);
  assert.deepEqual(await (await app(new Request("http://localhost/train-providers"))).json(), {
    providers: [{ id: "italo", capabilities: { schedule: true, price: true, liveStatus: true, stationBoard: true } }],
  });
  assert.deepEqual(((await (await app(new Request("http://localhost/providers"))).json()) as { providers: Array<{ id: string }> }).providers.map(({ id }) => id), ["itabus"]);
});

test("rate limits a client after 60 requests per minute", async context => {
  context.mock.timers.enable({ apis: ["Date"], now: 0 });
  const app = createApp([provider]);
  for (let request = 0; request < 60; request += 1) {
    assert.equal((await app(new Request("http://localhost/providers"), "client")).status, 200);
  }
  context.mock.timers.tick(59_000);
  const response = await app(new Request("http://localhost/providers"), "client");
  assert.equal(response.headers.get("retry-after"), "1");
  context.mock.timers.tick(1000);
  assert.equal((await app(new Request("http://localhost/providers"), "client")).status, 200);
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    error: { code: "RATE_LIMITED", message: "Rate limit exceeded" },
  });
  assert.equal((await app(new Request("http://localhost/health"), "client")).status, 200);
});

test("returns HTTP 200 for a successful empty journey search", async () => {
  const date = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  const response = await createApp([provider])(new Request(`http://localhost/journeys?origin=Roma&destination=Cosenza&date=${date}`));
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json() as { journeys: unknown[] }).journeys, []);
});

test("exposes every rail capability through HTTP before MCP", async () => {
  const date = new Date(Date.now() + 86_400_000 * 30).toISOString().slice(0, 10);
  const rail: RailProvider = {
    id: "italo",
    searchLocations: async () => [{ provider: "italo", id: "RMT", name: "Roma Termini", city: "Roma", source: "live", observedAt: "2026-10-25T08:00:00Z" }],
    searchJourneys: async () => [{ provider: "italo", journeyId: "italo-9920", origin: { id: "RMT", name: "Roma Termini" }, destination: { id: "MC-", name: "Milano Centrale" }, departure: `${date}T08:00:00+01:00`, arrival: `${date}T11:10:00+01:00`, durationMinutes: 190, changes: 0, legs: [], available: null, price: null, timetableSource: { source: "synthetic booking search", publishedAt: "2026-10-25T08:00:00Z", validFrom: date, validThrough: date } }],
  };
  const live: RailLiveProvider = {
    id: "italo",
    getTrainStatus: async () => ({ observedAt: "2026-10-25T10:00:00Z", source: "Italo In Viaggio", freshness: "date_unverified", delayMinutes: 12 }),
    getStationBoard: async ({ direction }) => ({ provider: "italo", station: { id: "RMT", name: "Roma Termini" }, direction, observedAt: "2026-10-25T10:00:00Z", source: "Italo In Viaggio (date unverified)", services: [{ trainNumber: "9920", scheduledTime: "10:00", delayMinutes: 12 }] }),
  };
  const app = createApp([], [rail], [live]);
  assert.equal((await app(new Request("http://localhost/train-locations?query=Roma&provider=italo"))).status, 200);
  const journeys = await app(new Request(`http://localhost/train-journeys?origin=RMT&destination=MC-&date=${date}&provider=italo`));
  assert.equal(journeys.status, 200);
  assert.equal(((await journeys.json()) as { journeys: unknown[] }).journeys.length, 1);
  assert.equal((await app(new Request(`http://localhost/train-status?provider=italo&trainNumber=9920&serviceDate=${date}&origin=RMT`))).status, 200);
  const board = await app(new Request("http://localhost/station-board?provider=italo&stationId=RMT&stationName=Roma%20Termini&direction=departures"));
  assert.equal(board.status, 200);
  assert.equal(((await board.json()) as { services: unknown[] }).services.length, 1);
});

test("returns HTTP 503 for a failed live rail search and 200 for successful empty results", async () => {
  const date = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  let failing = true;
  const quote: RailQuoteProvider = { id: "italo", searchLocations: async () => [], searchQuotes: async () => {
    if (failing) throw new Error("private upstream payload");
    return [];
  } };
  const app = createApp([], [new LiveRailProvider(quote)], []);
  const request = () => new Request(`http://localhost/train-journeys?origin=Roma&destination=Paola&date=${date}`);
  const failed = await app(request());
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { coverage: [{ provider: "italo", status: "error", count: 0 }], journeys: [], errors: [{ provider: "italo", code: "PROVIDER_UNAVAILABLE", message: "Rail provider request failed" }] });
  failing = false;
  const empty = await app(request());
  assert.equal(empty.status, 200);
  assert.deepEqual(await empty.json(), { coverage: [{ provider: "italo", status: "empty", count: 0 }], journeys: [], errors: [{ provider: "italo", code: "NO_JOURNEYS", message: "No train journeys found" }] });
});

test("pins HTTP bus results, preserves legacy responses and reports expired snapshots", async () => {
  const date = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
  let calls = 0;
  const changing: Provider = { ...provider, searchJourneys: async () => {
    calls++;
    return [1, 2].map((id) => ({ provider: "itabus", tripId: String(id), origin: { id: "ROM", name: "Roma" }, destination: { id: "COS", name: "Cosenza" }, departure: `${date}T08:00:00+01:00`, arrival: `${date}T12:00:00+01:00`, durationMinutes: 240, available: true, price: { amount: calls * 10 + id, currency: "EUR" } }));
  } };
  const app = createApp([changing], [], []);
  const query = `origin=Roma&destination=Cosenza&date=${date}`;
  const first = await (await app(new Request(`http://localhost/journeys?${query}&snapshot=true&limit=1`))).json() as { searchId: string; total: number };
  assert.equal(first.total, 2);
  const next = await (await app(new Request(`http://localhost/journeys?searchId=${first.searchId}&offset=1&limit=1`))).json() as { journeys: Array<{ price: { amount: number } }> };
  assert.equal(next.journeys[0]?.price.amount, 12); assert.equal(calls, 1);
  const legacy = await (await app(new Request(`http://localhost/journeys?${query}`))).json() as object;
  assert.equal("searchId" in legacy, false); assert.equal("total" in legacy, false);
  assert.equal((await app(new Request("http://localhost/journeys?searchId=00000000-0000-0000-0000-000000000000"))).status, 410);
  assert.equal((await app(new Request(`http://localhost/journeys?searchId=${first.searchId}&origin=Milano`))).status, 400);
  assert.equal((await app(new Request(`http://localhost/journeys?${query}&snapshot=wrong`))).status, 400);
});

test("returns live rail HTTP prices without changing bus routes", async () => {
  const date = new Date(Date.now() + 86_400_000 * 30).toISOString().slice(0, 10);
  const rail: RailProvider = { id: "italo", searchLocations: async () => [], searchJourneys: async () => [{ provider: "italo", journeyId: "italo-9904", origin: { id: "RMT", name: "Roma Termini" }, destination: { id: "MC_", name: "Milano Centrale" }, departure: `${date}T05:40:00+01:00`, arrival: `${date}T09:20:00+01:00`, durationMinutes: 220, changes: 0, legs: [{ trainNumber: "9904", origin: { id: "RMT", name: "Roma Termini" }, destination: { id: "MC_", name: "Milano Centrale" }, departure: `${date}T05:40:00+01:00`, arrival: `${date}T09:20:00+01:00` }], available: null, price: null, bookingUrl: "https://biglietti.italotreno.com/it/booking/ricerca", timetableSource: { source: "fixture", publishedAt: `${date}T00:00:00Z`, validFrom: date, validThrough: date } }] };
  const quote: RailQuoteProvider = { id: "italo", searchLocations: async () => [], searchQuotes: async () => [{ trainNumbers: ["9904"], departure: `${date}T05:40:00+01:00`, arrival: `${date}T09:20:00+01:00`, available: true, price: { amount: 34.9, currency: "EUR", observedAt: `${date}T00:00:00Z`, source: "fixture quote" }, observedAt: `${date}T00:00:00Z`, source: "fixture quote", legs: (await rail.searchJourneys({ origin: "Roma Termini", destination: "Milano Centrale", date, adults: 1, children: 0 }))[0]!.legs }] };
  const app = createApp([provider], [new LiveRailProvider(quote)], []);
  const train = await app(new Request(`http://localhost/train-journeys?origin=Roma%20Termini&destination=Milano%20Centrale&date=${date}&provider=italo`));
  assert.equal(((await train.json()) as { journeys: Array<{ price: { amount: number }; bookingUrl: string }> }).journeys[0]?.price.amount, 34.9);
  const bus = await app(new Request("http://localhost/locations?query=Roma&provider=itabus"));
  assert.equal(bus.status, 200);
  assert.equal(((await bus.json()) as { locations: Array<{ id: string }> }).locations[0]?.id, "ROM1");
});

test("HTTP accepts today's bus and rail date without shifting it or calling providers for past dates", async (context) => {
  context.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-11-04T23:30:00Z") });
  const received: string[] = [];
  const bus: Provider = { ...provider, searchJourneys: async (input) => { received.push(input.date); return []; } };
  const rail: RailProvider = { id: "trenitalia", searchLocations: async () => [], searchJourneys: async (input) => { received.push(input.date); return []; } };
  const app = createApp([bus], [rail], []);
  for (const path of ["journeys", "train-journeys"]) {
    for (const suffix of ["", "&snapshot=true&offset=0&limit=50"]) {
      const response = await app(new Request(`http://localhost/${path}?origin=Roma&destination=Paola&date=2026-11-05${suffix}`));
      assert.equal(response.status, 200);
      assert.equal((await response.json() as { errors: Array<{ code: string }> }).errors[0]?.code, "NO_JOURNEYS");
    }
    const past = await app(new Request(`http://localhost/${path}?origin=Roma&destination=Paola&date=2026-11-04`));
    assert.equal(past.status, 400);
  }
  assert.deepEqual(received, Array(4).fill("2026-11-05"));
});

test("never runs a fresh search on a malformed or mixed continuation", async () => {
  let calls = 0;
  const app = createApp([{ ...provider, searchJourneys: async () => { calls++; return []; } }], [{
    id: "italo", searchLocations: async () => [], searchJourneys: async () => { calls++; return []; },
  }], []);
  const date = new Date(Date.now() + 86400000 * 30).toISOString().slice(0, 10);
  const uuid = "00000000-0000-0000-0000-000000000000";
  for (const path of ["journeys", "train-journeys"]) {
    for (const id of ["", "%20", "invalid", uuid]) {
      const result = await app(new Request(`http://localhost/${path}?searchId=${id}&origin=Roma&destination=Milano&date=${date}`));
      assert.equal(result.status, 400);
    }
    for (const extra of ["snapshot=true", "searchId=", "other=1"]) {
      assert.equal((await app(new Request(`http://localhost/${path}?searchId=${uuid}&${extra}`))).status, 400);
    }
  }
  assert.equal(calls, 0);
  const legacy = await app(new Request(`http://localhost/journeys?snapshot=false&origin=Roma&destination=Milano&date=${date}`));
  const result = await legacy.json() as { total: number; searchId?: string };
  assert.equal(result.total, 0);
  assert.equal(result.searchId, undefined);
});
