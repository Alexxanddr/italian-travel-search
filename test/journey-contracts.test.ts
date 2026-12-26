import assert from "node:assert/strict";
import test from "node:test";
import { FedericoProvider, MarinoBusProvider, SalemiProvider } from "../src/providers/albatross.ts";
import { FlixBusProvider } from "../src/providers/flixbus.ts";
import { ItabusProvider } from "../src/providers/itabus.ts";
import { LiveRailProvider } from "../src/rail/booking.ts";
import { ItaloQuoteProvider } from "../src/rail/italo-quote.ts";
import { TrenitaliaQuoteProvider } from "../src/rail/trenitalia-quote.ts";

const input = { origin: "Roma", destination: "Milano", date: "2027-01-15", adults: 1, children: 0 };

// The same single-passenger trip in each booking protocol.
function operators(amount: unknown, currency: unknown = "EUR", departure = "2027-01-15T08:00:00+01:00") {
  const arrival = new Date(Date.parse(departure) + 3_600_000).toISOString();
  const origin = { code: "ROM", name: "Roma" }, destination = { code: "MIL", name: "Milano" };
  const albatross: typeof fetch = async request => {
    if (String(request).includes("/locations/")) return Response.json([
      { id: "ROM", description: "Roma" }, { id: "MIL", description: "Milano" },
    ]);
    return Response.json([{ calculatedPrice: amount, currency, trips: [{
      departureStopId: "ROM", arrivalStopId: "MIL", trip: { tripId: "bus" },
      departureDateTime: departure, arrivalDateTime: arrival,
    }] }]);
  };
  return {
    salemi: new SalemiProvider(albatross),
    federico: new FedericoProvider(albatross),
    marinobus: new MarinoBusProvider(albatross),
    itabus: new ItabusProvider(async request => String(request).endsWith("Api-Stations")
      ? Response.json({ data: [origin, destination] })
      : Response.json({ data: { outbound: { routes: [{
        id: "bus", origin, destination, departure_timestamp: departure, arrival_timestamp: arrival,
        rates: { standard: { price: amount, currency } },
      }] } } })),
    flixbus: new FlixBusProvider(async request => String(request).includes("autocomplete")
      ? Response.json([origin, destination].map(station => ({ ...station, id: station.code, is_flixbus_city: true })))
      : Response.json({ trips: [{ results: { bus: {
        departure: { date: departure }, arrival: { date: arrival }, status: "available",
        duration: { hours: 1 }, price: { total: amount, currency },
      } } }] })),
    trenitalia: new LiveRailProvider(new TrenitaliaQuoteProvider(async request => String(request).includes("locations/search")
      ? Response.json([{ id: 1, name: "Roma" }, { id: 2, name: "Milano" }])
      : Response.json({ solutions: [{ solution: {
        departureTime: departure, arrivalTime: arrival, status: "SALEABLE", price: { amount, currency },
        nodes: [{ origin: "Roma", destination: "Milano", departureTime: departure, arrivalTime: arrival, train: { name: "1000" } }],
      } }] }))),
    italo: new LiveRailProvider(new ItaloQuoteProvider(async (request, init) => {
      const url = String(request);
      if (init?.method === "DELETE") return Response.json({});
      if (url.endsWith("/login")) return Response.json({}, { headers: { "set-cookie": "BIGSessionToken=synthetic" } });
      if (url.endsWith("stations/list")) return Response.json({ ROM: origin, MIL: destination });
      if (url.endsWith("/booking")) return Response.json({ operationId: "operation", pollAfter: 0 });
      return Response.json({ trips: [{ direction: "forward", travelSolutions: [{ journeys: [{ serviceProvider: "ITALO", segments: [{
        departureStation: "ROM", arrivalStation: "MIL", trainNumber: "1000", std: departure, sta: arrival,
        fares: [{ availableCount: 1, paxFares: [{ fullPaxDiscountPrice: amount, currency }] }],
      }] }] }] }] });
    })),
  };
}

for (const id of Object.keys(operators(null)) as Array<keyof ReturnType<typeof operators>>) {
  test(id + " filters first departures by the Rome calendar and keeps overnight arrivals", async () => {
    for (const [date, departure, count] of [
      ["2027-01-15", "2027-01-14T22:59:59Z", 0],
      ["2027-01-15", "2027-01-14T23:00:00Z", 1],
      ["2027-01-15", "2027-01-15T22:30:00Z", 1],
      ["2027-01-15", "2027-01-15T23:00:00Z", 0],
      ["2027-03-28", "2027-03-28T01:00:00Z", 1],
      ["2027-03-28", "2027-03-28T22:00:00Z", 0],
      ["2027-10-31", "2027-10-30T22:00:00Z", 1],
      ["2027-10-31", "2027-10-31T02:30:00+02:00", 1],
      ["2027-10-31", "2027-10-31T02:30:00+01:00", 1],
      ["2027-10-31", "2027-10-31T23:00:00Z", 0],
    ] as const) {
      const source = operators(5, "EUR", departure)[id];
      const result = await source.searchJourneys({ ...input, date });
      assert.equal(result.length, count, departure);
      if (count) assert.equal(Date.parse(result[0]!.departure), Date.parse(departure));
    }
  });

  test(id + " distinguishes missing, zero, decimal and malformed fares", async () => {
    for (const amount of [false, true, " ", "", [], [3], {}, -1, "-1", "0x10", "1e2", "9".repeat(400)]) {
      await assert.rejects(operators(amount)[id].searchJourneys(input), { code: "INCOMPATIBLE_RESPONSE" }, JSON.stringify(amount));
    }
    await assert.rejects(operators(3, "??")[id].searchJourneys(input), { code: "INCOMPATIBLE_RESPONSE" });
    for (const [amount, expected] of [[undefined, null], [null, null], [0, 0], ["0.00", 0], ["12.30", 12.3]] as const) {
      const [trip] = await operators(amount)[id].searchJourneys(input);
      assert.ok(trip);
      if (expected === null) assert.equal(trip.price, null);
      else {
        assert.equal(trip.price?.amount, expected);
        assert.equal(trip.price?.currency, "EUR");
      }
    }
  });
}

test("preserves the original bus observation on cache hits and updates it only at TTL", async context => {
  const now = Date.parse("2027-01-14T10:00:00Z");
  context.mock.timers.enable({ apis: ["Date"], now });
  const { salemi, federico, marinobus, itabus, flixbus } = operators(15);
  for (const [advance, age] of [[0, 0], [59_000, 0], [1_000, 60_000]] as const) {
    context.mock.timers.tick(advance);
    for (const source of [salemi, federico, marinobus, itabus, flixbus]) {
      const [journey] = await source.searchJourneys(input);
      assert.equal(journey?.observedAt, new Date(now + age).toISOString());
      assert.equal(journey?.priceBasis, "unknown");
    }
  }
});
