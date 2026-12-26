import { AppError } from "./domain.ts";

const day = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit",
});

export function romeDay(instant: Date | string): string {
  if (typeof instant === "string" && !/(?:Z|[+-]\d\d:?\d\d)$/.test(instant)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Missing departure time zone", 502);
  }
  const timestamp = typeof instant === "string" ? Date.parse(instant) : instant.valueOf();
  if (!Number.isFinite(timestamp)) throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid departure time", 502);
  return day.format(timestamp);
}
