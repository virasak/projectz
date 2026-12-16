import type { JSX } from "@solidjs/web";
import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

function toClassValue(value: JSX.ClassValue): ClassValue {
  if (Array.isArray(value)) {
    return value.map((entry) => toClassValue(entry));
  }
  return value;
}

/** Combines class names conditionally and resolves Tailwind utility conflicts. */
export function cx(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export function combineClass(base: string, extra: JSX.ClassValue | undefined): string;
export function combineClass<State>(
  base: string,
  extra: JSX.ClassValue | ((state: State) => JSX.ClassValue) | undefined
): string | ((state: State) => string);
export function combineClass<State>(
  base: string,
  extra: JSX.ClassValue | ((state: State) => JSX.ClassValue) | undefined
): string | ((state: State) => string) {
  if (typeof extra === "function") {
    return (state: State) => cx(base, toClassValue(extra(state)));
  }
  return extra === undefined ? base : cx(base, toClassValue(extra));
}
