import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

/** Combines class names conditionally and resolves Tailwind utility conflicts. */
export function cx(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
