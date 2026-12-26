import type { Location, RailJourney, RailSearchInput, RailLiveStatus, RailPrice, RailLeg, StationBoard } from "../domain.ts";

export type RailOperator = "trenitalia" | "italo";

export interface RailProvider {
  readonly id: RailOperator;
  searchLocations(query: string, signal?: AbortSignal): Promise<Location[]>;
  searchJourneys(input: RailSearchInput, signal?: AbortSignal): Promise<RailJourney[]>;
}

export type RailQuote = {
  trainNumbers: string[];
  departure: string;
  arrival: string;
  available: boolean;
  price: RailPrice | null;
  observedAt: string;
  source: string;
  legs?: RailLeg[];
};

export interface RailQuoteProvider {
  readonly id: RailOperator;
  searchLocations(query: string, signal?: AbortSignal): Promise<Location[]>;
  searchQuotes(input: RailSearchInput, signal?: AbortSignal): Promise<RailQuote[]>;
}

export interface RailLiveProvider {
  readonly id: RailOperator;
  getTrainStatus(input: { trainNumber: string; serviceDate: string; origin: string }, signal?: AbortSignal): Promise<RailLiveStatus>;
  getStationBoard(input: { stationId: string; stationName: string; direction: "arrivals" | "departures" }, signal?: AbortSignal): Promise<StationBoard>;
}
