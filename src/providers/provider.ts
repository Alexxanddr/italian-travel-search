import type { Journey, Location, SearchInput } from "../domain.ts";

export type ProviderStatus = "available" | "limited" | "unavailable" | "blocked";

export function observedJourneys(journeys: Journey[], observedAt = new Date().toISOString()): Journey[] {
  return journeys.map(journey => ({ ...journey, observedAt, priceBasis: "unknown" }));
}

export interface Provider {
  readonly id: string;
  readonly status: ProviderStatus;
  readonly statusReason?: string;
  searchLocations(query: string, signal?: AbortSignal): Promise<Location[]>;
  searchJourneys(input: SearchInput, signal?: AbortSignal): Promise<Journey[]>;
}
