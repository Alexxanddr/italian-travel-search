import { AppError } from "./domain.ts";

export function fareAmount(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const amount = typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid fare amount", 502);
  }
  return amount;
}

export function fareCurrency(value: unknown): string {
  if (value === "€") return "EUR";
  if (typeof value !== "string" || !/^[A-Z]{3}$/.test(value)) {
    throw new AppError("INCOMPATIBLE_RESPONSE", "Invalid fare currency", 502);
  }
  return value;
}

export function euroFare(value: unknown, currency: unknown = "EUR") {
  const amount = fareAmount(value);
  if (amount === null) return null;
  if (fareCurrency(currency) !== "EUR") throw new AppError("INCOMPATIBLE_RESPONSE", "Expected a euro fare", 502);
  return { amount, currency: "EUR" };
}
