import type { JSX } from "@solidjs/web";

export function cx(...parts: ReadonlyArray<string | false | null | undefined>): string {
  return parts.filter((part): part is string => Boolean(part && part.length > 0)).join(" ");
}

export function combineClass<State>(
  base: string,
  extra: JSX.ClassValue | ((state: State) => JSX.ClassValue) | undefined
): JSX.ClassValue | ((state: State) => JSX.ClassValue) {
  if (typeof extra === "function") {
    return (state: State) => [base, extra(state)];
  }
  return extra === undefined ? base : [base, extra];
}
