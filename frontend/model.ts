import { stationMatches } from '../src/station-names.ts';
import type { Journey, Location, RailJourney, SearchInput } from './contracts.ts';

export type Mode = 'bus' | 'train';
export type Trip = { mode: Mode; data: Journey | RailJourney };
export type Query = SearchInput & { mode: 'both' | Mode };
export const locationName = (name: string) => name.replace(/\s*\(\s*tutte(?:\s+le\s+stazioni)?\s*\)\s*$/i, '').trim();
export function resolveRailLocation(locations: Location[], provider: string, query: string): Location | undefined {
  const candidates = locations.filter(l => l.provider === provider);
  const byId = candidates.find(l => l.id === query);
  if (byId) return byId;
  const matches = stationMatches(candidates, query);
  return matches.length === 1 ? matches[0] : undefined;
}
export const names: Record<string, string> = { itabus: 'Itabus', salemi: 'Autoservizi Salemi', federico: 'Autolinee Federico', marinobus: 'MarinoBus', flixbus: 'FlixBus', trenitalia: 'Trenitalia', italo: 'Italo' };
const dateParts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit' });
const timeFormat = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', hour: '2-digit', minute: '2-digit' });
const dayFormat = new Intl.DateTimeFormat('it-IT', { timeZone: 'Europe/Rome', day: 'numeric', month: 'short', year: 'numeric' });
const amountFormat = new Intl.NumberFormat('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const parts = (value: string | number | Date) => dateParts.format(new Date(value));
export const romeDate = (value: string | number | Date = Date.now()) => parts(value);
export const clock = (value: string) => timeFormat.format(new Date(value));
export const day = (value: string) => dayFormat.format(new Date(value.length === 10 ? `${value}T12:00:00+01:00` : value));
export const observation = (value: string) => `${day(value)}, ${clock(value)}`;
export const duration = (minutes: number) => `${Math.floor(minutes / 60)} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
export const rail = (trip: Trip): RailJourney | undefined => trip.mode === 'train' ? trip.data as RailJourney : undefined;
export const key = (trip: Trip) => `${trip.mode}:${trip.data.provider}:${'journeyId' in trip.data ? trip.data.journeyId : trip.data.tripId}`;
export function money(trip: Trip): string {
  const price = trip.data.price;
  return price === null ? 'Non disponibile' : `${amountFormat.format(price.amount)} ${price.currency}`;
}
export function safeBookingUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined; } catch { return undefined; }
}
export function readQuery(search: string, now = Date.now()): Query {
  const params = new URLSearchParams(search);
  const count = (name: string, min: number) => { const n = Number(params.get(name) ?? min); return Number.isInteger(n) && n >= min && n <= 9 ? n : min; };
  const date = params.get('date') ?? romeDate(now);
  const mode = params.get('mode');
  return { mode: mode === 'bus' || mode === 'train' ? mode : 'both', date, adults: count('adults', 1), children: count('children', 0),
    origin: (params.get('origin') ?? params.get(mode === 'train' ? 'trainOrigin' : 'busOrigin') ?? '').slice(0, 200),
    destination: (params.get('destination') ?? params.get(mode === 'train' ? 'trainDestination' : 'busDestination') ?? '').slice(0, 200) };
}
export function queryString(query: Query): string {
  const params = new URLSearchParams();
  for (const name of ['mode', 'origin', 'destination', 'date', 'adults', 'children'] as const) {
    params.set(name, String(query[name]));
  }
  return params.toString();
}
export function validQuery(query: Query, now = Date.now()): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(query.date)) return false;
  const time = Date.parse(`${query.date}T12:00:00Z`);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== query.date || query.date < romeDate(now)) return false;
  return !!(query.origin.trim() && query.destination.trim());
}
export type Filters = { mode: 'all' | Mode; operators: Set<string>; from: string; to: string; maxPrice: string; currency: string; changes: string; future: boolean };
function comparablePrice(trip: Trip) {
  const train = rail(trip);
  return train && !train.legs.some(leg => leg.includedInPrice === false) ? train.price : null;
}
export function filterTrips(trips: Trip[], filters: Filters, now = Date.now()): Trip[] {
  return trips.filter(trip => {
    const data = trip.data, price = comparablePrice(trip), changes = rail(trip)?.changes;
    const departure = clock(data.departure);
    return (filters.mode === 'all' || trip.mode === filters.mode) && (!filters.operators.size || filters.operators.has(data.provider)) &&
      (!filters.future || !departed(trip, now)) && (!filters.from || departure >= filters.from) && (!filters.to || departure <= filters.to) &&
      (!filters.maxPrice || (price !== null && price.currency === filters.currency && price.amount <= Number(filters.maxPrice))) &&
      (!filters.changes || (changes !== undefined && changes <= Number(filters.changes)));
  });
}
export function sortTrips(trips: Trip[], sort: string): Trip[] {
  return [...trips].sort((a, b) => {
    if (sort === 'price') {
      // Bus fares have no passenger basis in the HTTP contract; never rank them against rail totals.
      const pa = comparablePrice(a), pb = comparablePrice(b);
      if (!pa || !pb) return Number(!pa) - Number(!pb) || a.data.provider.localeCompare(b.data.provider) || Date.parse(a.data.departure) - Date.parse(b.data.departure);
      return pa.currency.localeCompare(pb.currency) || pa.amount - pb.amount || Date.parse(a.data.departure) - Date.parse(b.data.departure);
    }
    return (sort === 'duration' ? a.data.durationMinutes - b.data.durationMinutes : Date.parse(a.data.departure) - Date.parse(b.data.departure)) || key(a).localeCompare(key(b));
  });
}
export const departed = (trip: Trip, now = Date.now()) => Date.parse(trip.data.departure) <= now;
export function suggestions(trips: Trip[], now = Date.now()): Array<{ trip: Trip; label: string; reason: string }> {
  const available = trips.filter(t => t.data.available === true && !departed(t, now));
  const priced = available.filter(t => comparablePrice(t));
  const currencies = new Set(priced.map(t => t.data.price!.currency));
  const comparable = currencies.size === 1 ? priced : [];
  const cheap = sortTrips(comparable, 'price')[0], fast = sortTrips(available, 'duration')[0];
  const output: Array<{ trip: Trip; label: string; reason: string }> = [];
  if (cheap) output.push({ trip: cheap, label: 'Economico', reason: 'Totale ferroviario più basso nel confronto visibile, stessa valuta.' });
  if (fast && !output.some(x => key(x.trip) === key(fast))) output.push({ trip: fast, label: 'Veloce', reason: 'Durata minore tra le soluzioni disponibili nel confronto visibile.' });
  if (comparable.length > 2) {
    const minPrice = Math.min(...comparable.map(t => t.data.price!.amount)), maxPrice = Math.max(...comparable.map(t => t.data.price!.amount));
    const minDuration = Math.min(...comparable.map(t => t.data.durationMinutes)), maxDuration = Math.max(...comparable.map(t => t.data.durationMinutes));
    const score = (t: Trip) => (t.data.price!.amount - minPrice) / (maxPrice - minPrice || 1) + (t.data.durationMinutes - minDuration) / (maxDuration - minDuration || 1);
    const balance = [...comparable].sort((a,b) => score(a) - score(b))[0]!;
    if (!output.some(x => key(x.trip) === key(balance))) output.push({ trip: balance, label: 'Buon compromesso', reason: 'Prezzo e durata hanno lo stesso peso, normalizzati sul confronto ferroviario visibile.' });
  }
  return output;
}
