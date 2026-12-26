# Changelog

All notable changes will be documented here. Releases follow Semantic Versioning.

## 0.4.0 (unreleased)

- Check journey endpoints, connection order and the departure day in Europe/Rome before caching results. Italo itineraries without verifiable endpoints are rejected.
- Validate monetary values and passenger fares, prefer available Itabus offers, preserve live cancellation states and flag excluded transfers. Unavailable, incomplete or expired options no longer drive recommendations.
- Add optional provider coverage, observation times and bus price basis to HTTP and MCP results. Preserve these across snapshots and distinguish empty, partial and exhausted pages in MCP text.
- Reject malformed HTTP snapshot continuations with 400 before looking up providers. Distinguish upstream timeouts, oversized bodies and incompatible responses.
- Share concurrent provider lookups, stop work on disconnection and retain best-effort cleanup of anonymous Italo sessions.
- Preserve filters and focus during fragment navigation, honor retry windows and update results incrementally. Improve keyboard navigation, small screens and feedback about incomplete results.
- Align browser route handling across Vite and Node. Gate both release workflows on CI, verify the registry publisher archive and update development dependencies.

- Publish the unified frontend/API/MCP container as one multiarch image for linux/amd64 and linux/arm64.
- Add the dark Binario frontend with a unified city/date search, bus/train views, progressive provider results, stable snapshot pagination, filters and official booking links.
- Share HTTP domain types and show actual stops, nullable fares, passenger basis, partner operators and excluded-transfer warnings without inventing data.
- Bundle the frontend into the existing Node Docker image and listener, with static security headers, restricted assets and same-origin browser API aliases; preserve legacy HTTP and MCP routes.
- Add offline desktop/mobile and container verification, frontend CI and publication guards; document historical local-path metadata without rewriting Git history.

## 0.3.8 - 2026-11-05

- Preserve native Italo + Trenitalia regional connections, including Roma–Paola–Cosenza, with per-leg operators and a complete itinerary fare.
- Validate connection stations/times and complete passenger fares; preserve explicit provider failures and nullable prices.
- Show interchange stations in MCP text and cover partner connections through HTTP/MCP snapshots and offline fixtures.

## 0.3.7 - 2026-11-05

- Accept same-day bus and train journey searches using the Europe/Rome calendar; continue rejecting past and invalid dates.
- Clarify the shared HTTP/MCP date contract and add midnight/DST regressions.

## 0.3.6 - 2026-10-27

- Exclude FlixBus next-day suggestions using the Europe/Rome departure date and use the Italian booking site for EUR links.
- Preserve Itabus city-wide stop coverage, explicit stop IDs and valid pre-filled search links.
- Add optional physical-stop names, city and address for Albatross journeys without making search depend on metadata availability.
- Preserve Trenitalia urban-transfer descriptions, fare exclusions and journey warnings in HTTP/MCP, compact text and snapshots.
- Add regressions for the discrepancies observed against official sites in Chrome.

## 0.3.5 - 2026-10-27

- Use live Trenitalia/Italo station catalogs and booking solutions exclusively; remove NeTEx parsing, refresh commands, dataset paths and the XML dependency.
- Preserve HTTP/MCP tools, provenance fields, nullable fares, live status/boards and partial results; failed operators no longer return theoretical timetable journeys.
- Resolve Italo station names from the live catalog when searches use returned IDs.
- Remove dataset initialization and mounts from the deployment; retain old volumes for rollback.
- Add opt-in immutable bus/train search snapshots shared by HTTP and MCP, with five-minute expiry, bounded process memory and explicit expired-search errors.

## 0.3.4 - 2026-10-27

- Share provider caches and the search budget across stateless MCP exchanges and HTTP adapters.
- Add compatible offset pagination to bus journeys and location searches.
- Bound keyed caches, upstream body reads, MCP payloads and NeTEx decoding/redirects.
- Keep live rail quotes and station discovery available when timetables fail and respect successful empty quotes.
- Convert XML journey and pattern records during parsing to reduce NeTEx import memory.
- Correct boarding dates and connections across midnight, Italian date validation, missing prices and station-ID reuse.
- Drain connections on shutdown, exempt liveness from throttling and emit safe request diagnostics.
- Derive the MCP runtime version from package metadata and verify private-file exclusions before publishing.
- Test supported Node 22/24 and current Node 26 in CI.
- Avoid container rebuilds for documentation/test-only commits and document MCPHub schema reloads.

## 0.3.3 - 2026-10-27

- Accept Italo NeTEx station IDs directly in live station-board requests.
- Resolve a unique dated Trenitalia status record when callers only know a journey-leg origin.
- Keep public provider documentation aligned with private research-note conventions.
- Exclude local private research notes from npm package contents.

## 0.3.2 - 2026-10-26

- Renamed the npm package, MCP Registry identity, executable, server, deployment, and documentation to `italian-travel-search`.

## 0.3.1 - 2026-10-26

- Updated repository, issue tracker, documentation, and container image references after the GitHub repository rename to `italian-travel-search`.

## 0.3.0 - 2026-10-26

- Added stateless MCP Streamable HTTP at `/mcp` while preserving stdio.
- Added a non-root OCI image and automated GHCR publishing.
- Documented container initialization of the authorized NAP timetable caches.
- Made successful Trenitalia and Italo booking searches authoritative, preserving live multi-change solutions and removing theoretical unquoted combinations.
- Split the HTTP contract into detailed bus and train guides with examples and upstream protocol inventories.

## 0.2.0 - 2026-10-25

- Added opt-in local NeTEx schedule search for Trenitalia and Italo with source coverage metadata.
- Added five rail MCP tools while preserving all existing bus contracts.
- Enabled verified Italo live boards and standalone date-unverified status.
- Added exact-match Trenitalia lefrecce quote enrichment and ViaggiaTreno train/board adapters with partial-failure behavior.
- Added Italo anonymous planning-session quote enrichment, exact timetable matching, official search links, and best-effort temporary-resource cleanup.

## 0.1.9 - 2026-10-25

- Sort aggregate journeys globally before applying the result limit.
- Use the maximum result limit by default (`50`) for HTTP and MCP searches.

## 0.1.8 - 2026-10-25

- Added a native FlixBus provider with normalized locations, journeys, prices, and booking links.

## 0.1.7 - 2026-10-24

- Clarified aggregate MCP searches must use shared location names because location IDs are provider-specific.

## 0.1.6 - 2026-10-24

- Fixed MCPHub output validation by removing provider-internal location fields from structured MCP results.

## 0.1.5 - 2026-10-24

- Fixed GitHub Actions trusted publishing by using npm 11.5.1 or newer.
- Updated the release actions and official MCP Registry publisher.

## 0.1.2 - 2026-10-24

- Bumped version to `0.1.2` after `0.1.1`.
- Aligned `server.json` version and description length (<= 100 characters) for official MCP Registry validation.

## 0.1.0 - 2026-10-24

- Initial public release of the API and MCP server.
- Read-only normalized journey and location search for Itabus, Autoservizi Salemi, Autolinee Federico, and MarinoBus.
- Local stdio MCP server support (`list_providers`, `search_locations`, `search_journeys`).
- MIT License, public repository metadata, and automated npm/MCP Registry publishing.
