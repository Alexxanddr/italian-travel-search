import assert from "node:assert/strict";
import test from "node:test";
import { AppError } from "../src/domain.ts";
import { TrenitaliaQuoteProvider } from "../src/rail/trenitalia-quote.ts";
import { LiveRailProvider } from "../src/rail/booking.ts";

const input = { origin: "Roma Termini", destination: "Milano Centrale", date: "2026-11-10", adults: 1, children: 0 };

test("normalizes saleability and prices from a synthetic lefrecce quote", async () => {
  const fetcher: typeof fetch = async (request) => String(request).includes("locations/search")
    ? Response.json([{ id: String(request).includes("Roma") ? 1 : 2, name: String(request).includes("Roma") ? "Roma Termini" : "Milano Centrale" }])
    : Response.json({ solutions: [{ solution: { id: "synthetic-1", departureTime: "2026-11-10T08:10:00+01:00", arrivalTime: "2026-11-10T11:50:00+01:00", status: "SALEABLE", price: { amount: 44.9, currency: "€", hideAmount: false }, trains: [{ name: "9516" }], nodes: [{ origin: "Roma Termini", bdoOrigin: "S08409", destination: "Milano Centrale", departureTime: "2026-11-10T08:10:00+01:00", arrivalTime: "2026-11-10T11:50:00+01:00", train: { name: "9516" } }] } }, { solution: { id: "synthetic-2", departureTime: "2026-11-10T09:00:00+01:00", arrivalTime: "2026-11-10T13:00:00+01:00", status: "NOT_SALEABLE", trains: [{ acronym: "UB" }], nodes: [{ origin: "Roma Termini", destination: "Milano Centrale", departureTime: "2026-11-10T09:00:00+01:00", arrivalTime: "2026-11-10T13:00:00+01:00", train: { acronym: "UB" } }] } }] });
  const quotes = await new TrenitaliaQuoteProvider(fetcher).searchQuotes(input);
  assert.deepEqual(quotes[0]?.trainNumbers, ["9516"]);
  assert.equal(quotes[0]?.price?.amount, 44.9);
  assert.equal(quotes[0]?.price?.currency, "EUR");
  assert.equal(quotes[0]?.legs?.[0]?.origin.id, "S08409");
  assert.equal(quotes[1]?.available, false);
  assert.equal(quotes[1]?.price, null);
  assert.deepEqual(quotes[1]?.trainNumbers, ["UB"]);
});

test("preserves urban-transfer exclusion and exposes the warning without changing the quoted price", async () => {
  const provider = new TrenitaliaQuoteProvider(async () => Response.json({ solutions: [{ solution: {
    id: "synthetic-transfer", departureTime: "2026-11-10T22:43:00+01:00", arrivalTime: "2026-11-11T05:22:00+01:00",
    status: "SALEABLE", price: { amount: 46.5, currency: "EUR" }, nodes: [
      { origin: "Roma Termini", destination: "Roma Ostiense", departureTime: "2026-11-10T22:43:00+01:00", arrivalTime: "2026-11-10T23:00:00+01:00", train: { name: null, acronym: "UB", urban: true, trainCategory: "Urban transport (not included in the price)", denomination: "Urban transport from Roma Termini to Roma Ostiense" } },
      { origin: "Roma Ostiense", destination: "Paola", departureTime: "2026-11-10T23:30:00+01:00", arrivalTime: "2026-11-11T05:22:00+01:00", train: { name: "795", urban: false } },
    ],
  } }] }));
  const journey = (await new LiveRailProvider(provider).searchJourneys({ ...input, origin: "IT::StopPlace:1", destination: "IT::StopPlace:2" }))[0]!;
  assert.equal(journey.price?.amount, 46.5);
  assert.equal(journey.legs[0]?.transportMode, "urban_transfer");
  assert.equal(journey.legs[0]?.includedInPrice, false);
  assert.equal(journey.legs[1]?.includedInPrice, undefined);
  assert.deepEqual(journey.warnings, ["Transfer not included in quoted price: Roma Termini → Roma Ostiense"]);
});

test("fails safely on quote rate limits and ambiguous locations", async () => {
  await assert.rejects(new TrenitaliaQuoteProvider(async () => new Response("", { status: 429 })).searchQuotes(input), (error: unknown) => error instanceof AppError && error.code === "RATE_LIMITED");
  await assert.rejects(new TrenitaliaQuoteProvider(async () => Response.json([{ id: 1, name: "Roma Termini" }, { id: 2, name: "Roma Termini" }])).searchQuotes(input), (error: unknown) => error instanceof AppError && error.code === "AMBIGUOUS_LOCATION");
});

test("reports the upstream pagination bound instead of silently returning a truncated set", async () => {
  const provider = new TrenitaliaQuoteProvider(async () => Response.json({ solutions: Array.from({ length: 10 }, (_, index) => ({ solution: {
    id: String(index), departureTime: "2026-11-10T08:00:00+01:00", arrivalTime: "2026-11-10T10:00:00+01:00", nodes: [{ origin: "Roma", destination: "Milano", departureTime: "2026-11-10T08:00:00+01:00", arrivalTime: "2026-11-10T10:00:00+01:00", train: { name: "1000" } }],
  } })) }));
  await assert.rejects(provider.searchQuotes({ ...input, origin: "IT::StopPlace:otherTRENITALIA:1", destination: "IT::StopPlace:otherTRENITALIA:2" }), /pagination safety limit/);
});

test("provides cached live station discovery without a timetable cache", async () => {
  let requests = 0;
  const provider = new TrenitaliaQuoteProvider(async () => { requests += 1; return Response.json([{ id: 123, name: "Roma Termini" }]); });
  const stations = await provider.searchLocations("Roma");
  assert.equal(stations[0]?.id, "IT::StopPlace:otherTRENITALIA:123");
  assert.equal(stations[0]?.source, "live");
  await provider.searchLocations("Roma");
  assert.equal(requests, 1);
});

test("recognizes explicit inclusion, exclusion and unknown urban transfer conditions", async () => {
  for (const [description, expected] of [["Biglietto non incluso nel prezzo", false], ["Ticket included in the price", true], ["Urban transfer", undefined]] as const) {
    const departureTime = "2026-11-10T09:00:00+01:00", arrivalTime = "2026-11-10T09:20:00+01:00";
    const source = new TrenitaliaQuoteProvider(async () => Response.json({ solutions: [{ solution: {
      departureTime, arrivalTime, nodes: [{ origin: "Roma Termini", destination: "Roma Ostiense", departureTime, arrivalTime,
        train: { acronym: "UB", denomination: description } }],
    } }] }));
    const [journey] = await new LiveRailProvider(source).searchJourneys({ ...input, origin: "IT::StopPlace:1", destination: "IT::StopPlace:2" });
    assert.equal(journey?.legs[0]?.includedInPrice, expected);
    assert.equal(Boolean(journey?.warnings?.length), expected === false);
  }
});

test("reuses exact discovery names, groups and localized aliases without guessing stops", async () => {
  const rows = [{ id: 1, name: "Roma ( Tutte Le Stazioni )" }, { id: 2, name: "Roma Termini (Rome)" }, { id: 3, name: "Rende" }];
  const ids: number[] = [];
  const provider = new TrenitaliaQuoteProvider(async (url, init) => {
    if (String(url).includes("locations/search")) return Response.json(rows);
    ids.push(JSON.parse(String(init?.body)).departureLocationId);
    return Response.json({ solutions: [] });
  });
  const search = (origin: string) => provider.searchQuotes({ ...input, origin, destination: "IT::StopPlace:4" });
  for (const location of await provider.searchLocations("Roma")) {
    await search(location.name);
    await search(location.id);
  }
  await search("Roma");
  await search("Roma Termini");
  assert.deepEqual(ids, [1,1,2,2,3,3,1,2]);
  await assert.rejects(search("Rende (Cosenza Nord)"), { code: "UNKNOWN_LOCATION" });
});

test("recovers immediately from an empty leg list without poisoning the quote cache", async () => {
  const departureTime = "2026-11-10T09:00:00+01:00", arrivalTime = "2026-11-10T10:00:00+01:00";
  const nodes: object[] = [];
  const source = new LiveRailProvider(new TrenitaliaQuoteProvider(async () =>
    Response.json({ solutions: [{ solution: { departureTime, arrivalTime, nodes } }] })));
  const query = { ...input, origin: "IT::StopPlace:1", destination: "IT::StopPlace:2" };
  await assert.rejects(source.searchJourneys(query), { code: "INCOMPATIBLE_RESPONSE" });
  nodes.push({ origin: "Roma", destination: "Milano", departureTime, arrivalTime, train: { name: "1000" } });
  assert.equal((await source.searchJourneys(query))[0]?.legs.length, 1);
});

test("keeps simultaneous trains without IDs, deduplicates repeats and rejects overlapping legs", async () => {
  const departureTime = "2026-11-10T09:00:00+01:00", arrivalTime = "2026-11-10T10:00:00+01:00";
  const solution = (name: string) => ({ solution: { departureTime, arrivalTime, nodes: [
    { origin: "Roma", destination: "Milano", departureTime, arrivalTime, train: { name } },
  ] } });
  const solutions = [solution("1000"), solution("2000"), solution("1000")];
  const search = () => new TrenitaliaQuoteProvider(async () => Response.json({ solutions }))
    .searchQuotes({ ...input, origin: "IT::StopPlace:1", destination: "IT::StopPlace:2" });
  assert.deepEqual((await search()).map(q => q.trainNumbers), [["1000"], ["2000"]]);
  solutions[0]!.solution.nodes.push({ ...solutions[0]!.solution.nodes[0]!, departureTime: "2026-11-10T09:45:00+01:00" });
  await assert.rejects(search(), { code: "INCOMPATIBLE_RESPONSE" });
});

test("reuses Trenitalia station discovery and shares only matching quote requests", async () => {
  let lookups = 0, quotes = 0;
  const provider = new TrenitaliaQuoteProvider(async request => {
    if (String(request).includes("locations/search")) {
      lookups++;
      return Response.json([{ id: 1, name: "Roma Termini" }, { id: 2, name: "Milano Centrale" }]);
    }
    quotes++;
    return Response.json({ solutions: [] });
  });
  await provider.searchLocations(input.origin);
  await Promise.all([provider.searchQuotes(input), provider.searchQuotes(input), provider.searchQuotes({ ...input, adults: 2 })]);
  assert.equal(lookups, 2);
  assert.equal(quotes, 2);
});
