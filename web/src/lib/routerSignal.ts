import { createSignal, onCleanup } from "solid-js";
import { type AppRoute, parseLocation } from "../router";

function routesEqual(a: AppRoute, b: AppRoute): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  switch (a.kind) {
    case "workspace":
      return (
        b.kind === "workspace" &&
        a.projectKey === b.projectKey &&
        a.tab === b.tab &&
        a.view === b.view
      );
    case "ticket":
      return b.kind === "ticket" && a.idOrKey === b.idOrKey;
    case "device":
      return b.kind === "device" && a.code === b.code;
    case "statechart":
      return b.kind === "statechart" && a.status === b.status;
    case "admin":
      return true;
  }
}

export function createAppRouter(): [
  () => AppRoute,
  (url: string, options?: { replace?: boolean }) => void,
] {
  const [route, setRoute] = createSignal<AppRoute>(
    parseLocation(window.location.pathname, window.location.search),
    { equals: routesEqual }
  );

  const handlePopState = () => {
    setRoute(parseLocation(window.location.pathname, window.location.search));
  };

  window.addEventListener("popstate", handlePopState);
  onCleanup(() => {
    window.removeEventListener("popstate", handlePopState);
  });

  const navigate = (url: string, options?: { replace?: boolean }) => {
    const target = new URL(url, window.location.origin);
    const nextUrl = target.pathname + target.search + target.hash;
    const currentUrl =
      window.location.pathname + window.location.search + window.location.hash;
    if (nextUrl === currentUrl) {
      setRoute(parseLocation(target.pathname, target.search));
      return;
    }
    if (options?.replace) {
      window.history.replaceState(null, "", nextUrl);
    } else {
      window.history.pushState(null, "", nextUrl);
    }
    setRoute(parseLocation(target.pathname, target.search));
  };

  return [route, navigate];
}
