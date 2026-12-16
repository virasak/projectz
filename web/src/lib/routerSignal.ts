import { createSignal, onCleanup } from "solid-js";
import { type AppRoute, parseLocation } from "../router";

export function createAppRouter(): [
  () => AppRoute,
  (url: string, options?: { replace?: boolean }) => void,
] {
  const [route, setRoute] = createSignal<AppRoute>(
    parseLocation(window.location.pathname, window.location.search)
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
    if (options?.replace) {
      window.history.replaceState(null, "", target.pathname + target.search + target.hash);
    } else {
      window.history.pushState(null, "", target.pathname + target.search + target.hash);
    }
    setRoute(parseLocation(target.pathname, target.search));
  };

  return [route, navigate];
}
