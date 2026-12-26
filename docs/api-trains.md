# Train HTTP API

Replace `YYYY-MM-DD` in requests with a real service date. Journey searches accept today or a later date in `Europe/Rome`.

## Sources and price behavior

The train API uses Trenitalia and Italo live booking APIs for station catalogs,
journeys, passenger-specific total prices and availability. No local timetable
dataset, NAP download or import process is required.

Successful booking responses, including empty searches, are authoritative.
When an operator fails, it contributes only an explicit provider error;
successful results from other operators remain. There is no timetable fallback
or locally calculated connection. Every connection comes from reported legs.

A non-saleable solution can contain `price: null` and `available: false`.
Missing prices are never converted to zero or inferred. The legacy field name
`timetableSource` remains for compatibility and now always describes the live
booking observation, not a local dataset.

Locations have `source: live`. Existing namespaced IDs remain accepted and
can be reused directly in journey/board calls with the matching provider.
Trenitalia discovery and name resolution share up to 50 matches. Use precise station names.
The `schedule` capability means journey times can be searched live.

## `GET /train-providers`

Returns enabled capabilities without making upstream calls.

```sh
curl 'http://127.0.0.1:3000/train-providers'
```

```json
{
  "providers": [
    { "id": "trenitalia", "capabilities": { "schedule": true, "price": true, "liveStatus": true, "stationBoard": true } },
    { "id": "italo", "capabilities": { "schedule": true, "price": true, "liveStatus": true, "stationBoard": true } }
  ]
}
```

## Maintainer protocol inventory

These endpoints are implementation evidence for maintainers, not public
service routes. They require no customer account or API key in this deployment.

| Capability | Method and endpoint | Session behavior |
|---|---|---|
| Trenitalia stations | `GET https://www.lefrecce.it/Channels.Website.BFF.WEB/website/locations/search?name=…&limit=50` | Anonymous |
| Trenitalia journeys/prices | `POST …/website/ticket/solutions` | Anonymous; pages of 10, offsets `0..90`, deduplicated by solution ID or the ordered train, stop and timestamp sequence when absent |
| Trenitalia status | ViaggiaTreno `cercaNumeroTrenoTrenoAutocomplete/{number}` then `andamentoTreno/{originCode}/{number}/{epoch}` | Anonymous; candidate must match date and origin |
| Trenitalia board | ViaggiaTreno `autocompletaStazione/{name}` then `arrivi` or `partenze` | Anonymous |
| Italo anonymous login | `POST https://biglietti.italotreno.com/api/login` | Creates a short-lived anonymous bearer session |
| Italo stations | `POST https://api-biglietti.italotreno.com/api/v1/stations/list` | Anonymous for discovery; bearer plus working-session ID inside quote searches |
| Italo journeys/prices | `POST …/api/v1/booking`, then `GET …/booking/status/{operationId}` | Polls for at most 20 seconds; booking and working session are deleted best-effort |
| Italo status/board | `GET https://italoinviaggio.italotreno.com/api/RicercaTrenoService` or `RicercaStazioneService` | Anonymous; status date remains unverified |

Trenitalia quote requests include location IDs, date/time, adult/child counts,
sorting and pagination criteria. Italo quote requests include station IDs,
date, passenger counts and the temporary working-session ID. Neither adapter
selects fares, reserves seats, starts payment, or retains upstream tokens.

Quote results are cached for 60 seconds. Trenitalia requests time out after
five seconds; Italo individual requests after eight seconds with a bounded
20-second polling operation. HTTP `429`, timeouts, malformed JSON, oversized
responses, ambiguous stations, and cleanup behavior are mapped to the error
codes documented in [HTTP API](api.md).

Both operators filter the first departure by calendar day in `Europe/Rome`.
Overnight arrivals and later legs remain valid. Explicit offsets identify
the instant even during the autumn clock change. Ambiguous or nonexistent
local times without an offset are rejected. If the Trenitalia
100-result safety bound is reached, the quote fails explicitly with
`QUOTE_UNAVAILABLE`; it is never presented as a complete live response.
Italo supports direct single-segment services and the verified native booking
shape containing an Italo journey followed by a Trenitalia regional journey,
with one segment per journey. Other shapes still fail explicitly. These are
connections already offered by the booking API, not independently combined tickets.

Italo checks the first departure and last arrival against the requested
station codes before caching. For an explicit group such as `Roma (Tutte)`,
the adapter also accepts a catalog station whose name starts with that city
followed by a space. Individual stations require an exact code. Missing
endpoint codes and mismatched solutions produce `INCOMPATIBLE_RESPONSE`.

## `GET /train-locations`

| Parameter | Required | Meaning |
|---|---:|---|
| `query` | yes | Partial station name or operator station ID |
| `provider` | no | `trenitalia` or `italo`; omission searches both |

```sh
curl 'http://127.0.0.1:3000/train-locations?query=Roma'
```

```json
{
  "locations": [
    {
      "provider": "trenitalia",
      "id": "IT::StopPlace:otherTRENITALIA:830008409",
      "name": "ROMA TERMINI",
      "city": "ROMA TERMINI",
      "source": "live",
      "observedAt": "2026-10-22T14:15:47Z"
    },
    {
      "provider": "italo",
      "id": "IT::StopPlace:RMT",
      "name": "Roma Termini (Rome)",
      "city": "Roma Termini (Rome)",
      "source": "live",
      "observedAt": "2026-10-24T02:03:28+02:00"
    }
  ],
  "errors": []
}
```

Use station names for cross-operator searches. IDs take precedence over exact
names, followed by translated city suffixes (Rome, Milan, Venice, Florence,
Naples, Turin and Genoa) and explicit all-stations groups. Other parenthetical
qualifiers distinguish physical stations. Ambiguous names require a station ID. IDs are operator-specific.

## `GET /train-journeys`

| Parameter | Required | Default | Constraints |
|---|---:|---:|---|
| `origin` | yes | — | Exact station name or matching operator station ID |
| `destination` | yes | — | Exact station name or matching operator station ID |
| `date` | yes | — | Today or a future date in `Europe/Rome`, in `YYYY-MM-DD` format |
| `adults` | no | `1` | Integer from 1 through 9 |
| `children` | no | `0` | Integer from 0 through 9 |
| `provider` | no | both | `trenitalia` or `italo` |

```sh
curl 'http://127.0.0.1:3000/train-journeys?origin=Roma%20Termini&destination=Milano%20Centrale&date=YYYY-MM-DD&adults=1&children=0'
```

```sh
curl 'http://127.0.0.1:3000/train-journeys?origin=ROMA%20TERMINI&destination=COSENZA&date=YYYY-MM-DD&adults=1&children=0&provider=trenitalia'
```

Abbreviated response (the real `legs` array contains every leg):

```json
{
  "journeys": [
    {
      "provider": "trenitalia",
      "journeyId": "trenitalia:quote:2026-10-30:0",
      "origin": { "id": "S08409", "name": "Roma Termini" },
      "destination": { "id": "Cosenza", "name": "Cosenza" },
      "departure": "2026-10-30T08:06:00.000+01:00",
      "arrival": "2026-10-30T17:07:00.000+01:00",
      "durationMinutes": 541,
      "changes": 2,
      "legs": [
        {
          "trainNumber": "12655",
          "origin": { "id": "S08409", "name": "Roma Termini" },
          "destination": { "id": "S08640", "name": "Formia-Gaeta" },
          "departure": "2026-10-30T08:06:00.000+01:00",
          "arrival": "2026-10-30T09:44:00.000+01:00"
        }
      ],
      "available": true,
      "price": {
        "amount": 35.05,
        "currency": "EUR",
        "observedAt": "2026-10-26T10:30:00.000Z",
        "source": "Trenitalia lefrecce quote"
      },
      "bookingUrl": "https://www.lefrecce.it/Channels.Website.WEB/",
      "timetableSource": {
        "source": "Trenitalia lefrecce booking search",
        "publishedAt": "2026-10-26T10:30:00.000Z",
        "validFrom": "2026-10-30",
        "validThrough": "2026-10-30"
      }
    }
  ],
  "errors": []
}
```

The price is the total for the requested passengers at `observedAt`, not a
per-person price. `bookingUrl` is only for manual continuation. The HTTP route
returns the complete result set; MCP adds `offset` and `limit` pagination.

### Cosenza connections via Paola

Search for `destination=Cosenza` normally. The destination is never rewritten
to Paola. Trenitalia returns its own through solutions; Italo can offer an
Italo train to Paola plus a Trenitalia regional train to Cosenza in the same
planning response. Both legs are preserved with their actual station names,
train numbers and timestamps. `changes` is 1 and total duration includes the
wait at Paola; intermediate stops on the same train do not count as changes.

`provider: "italo"` identifies the booking source, not every operating carrier.
Each Italo booking leg exposes optional `operator: "italo" | "trenitalia"`.
The existing `bookingUrl` continues on Italo's official booking site.

The connection price sums the cheapest available quoted segment fares for all
requested passengers, rounded to cents, with provenance identifying the partner
connection. It is never just the Roma–Paola fare. If either leg has no complete
passenger quote or sufficient availability, the journey remains visible with
`price: null` and `available: false`. Mixed-operator results do not inherit the
first leg's fare name or travel class as a label for the whole itinerary.
Unknown stations/operators, overlapping legs, disconnected endpoints and
unverified multi-segment structures produce explicit provider errors. The server
does not generate a regional transfer or fall back to an arrival in Paola.

### Transfers outside the quoted fare

Trenitalia booking solutions may include an urban transfer between stations.
The legacy `trainNumber` field remains (for example `UB`), but an urban
leg is explicitly marked `transportMode: "urban_transfer"`. When the
source states that its ticket is excluded, the leg has
`includedInPrice: false` and the journey includes a `warnings` array.
`description` optionally preserves the source's transfer description.

```json
{
  "trainNumber":"UB",
  "transportMode":"urban_transfer",
  "includedInPrice":false,
  "description":"Urban transport (not included in the price) from Roma Termini to Roma Ostiense"
}
```

The adapter checks category, denomination and description for explicit fare
conditions. Exclusion takes precedence. Binario keeps these fares visible
but omits them from budget filters and total-price comparisons.

Always show the warnings alongside the fare. Do not present UB as a train
or imply that the quoted price covers a transfer explicitly excluded by the
provider. The price stays exactly as quoted; no extra cost is estimated.
Absent `includedInPrice` means unreported, not true or false.

## `GET /train-status`

| Parameter | Required | Meaning |
|---|---:|---|
| `provider` | yes | `trenitalia` or `italo` |
| `trainNumber` | yes | Operator train number |
| `serviceDate` | yes | Date in `YYYY-MM-DD` |
| `origin` | yes | Trenitalia service-origin name/`S...` code (or a journey-leg origin when the date has one matching record), or Italo station code |

```sh
curl 'http://127.0.0.1:3000/train-status?provider=trenitalia&trainNumber=9516&serviceDate=YYYY-MM-DD&origin=Roma%20Termini'
```

```json
{
  "observedAt": "2026-11-15T08:30:00.000Z",
  "source": "ViaggiaTreno",
  "freshness": "current",
  "delayMinutes": 7,
  "cancelled": false
}
```

A missing `cancelled` value means unknown. Both true and false are preserved
on status and boards. A ViaggiaTreno status without a delay or a cancellation
flag is incompatible. Service dates are trimmed on both transports.

Italo status can be `date_unverified`: its upstream response does not prove
that the returned instance belongs to the requested date.

## `GET /station-board`

| Parameter | Required | Meaning |
|---|---:|---|
| `provider` | yes | `trenitalia` or `italo` |
| `stationId` | yes | Station ID returned by `/train-locations`; raw operator codes are also accepted |
| `stationName` | yes | Exact station name used for safe resolution |
| `direction` | yes | `arrivals` or `departures` |

```sh
curl 'http://127.0.0.1:3000/station-board?provider=italo&stationId=IT%3A%3AStopPlace%3ARMT&stationName=Roma%20Termini%20%28Rome%29&direction=departures'
```

```json
{
  "provider": "italo",
  "station": { "id": "RMT", "name": "Roma Termini" },
  "direction": "departures",
  "observedAt": "2026-10-26T10:30:00.000Z",
  "source": "Italo In Viaggio (date unverified)",
  "services": [
    { "trainNumber": "9920", "scheduledTime": "10:00", "delayMinutes": 4 }
  ]
}
```
