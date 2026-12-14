import { useSyncExternalStore } from "react";

export type Route =
  | { page: "today" }
  | { page: "atlas"; topic?: string; level?: string; q?: string; view?: string }
  | { page: "learn" }
  | { page: "practice" }
  | { page: "me" }
  | { page: "about" };

export type PrimaryTab = "today" | "atlas" | "practice" | "me";

export const PRIMARY_TABS: readonly PrimaryTab[] = ["today", "atlas", "practice", "me"];

export function isPrimaryTab(page: Route["page"]): page is PrimaryTab {
  return page === "today" || page === "atlas" || page === "practice" || page === "me";
}

export interface Location {
  route: Route;
  /** Word sheet open on top of the route. */
  word: string | null;
}

function safeDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parse(hash: string): Location {
  const [path, query = ""] = hash.replace(/^#/, "").split("?");
  const params = new URLSearchParams(query);
  const word = params.get("w");
  const seg = path.split("/").filter(Boolean);
  let route: Route = { page: "today" };
  if (seg[0] === "atlas")
    route = {
      page: "atlas",
      topic: params.get("topic") || undefined,
      level: params.get("level") || undefined,
      q: params.get("q") || undefined,
      view: params.get("view") || undefined,
    };
  else if (seg[0] === "learn") route = { page: "learn" };
  else if (seg[0] === "practice") route = { page: "practice" };
  else if (seg[0] === "me") route = { page: "me" };
  else if (seg[0] === "about") route = { page: "about" };
  else if (seg[0] === "w" && seg[1]) return { route: { page: "atlas" }, word: safeDecode(seg[1]) };
  return { route, word };
}

export function href(route: Route, word?: string | null) {
  const params = new URLSearchParams();
  if (route.page === "atlas") {
    if (route.topic) params.set("topic", route.topic);
    if (route.level) params.set("level", route.level);
    if (route.q) params.set("q", route.q);
    if (route.view) params.set("view", route.view);
  }
  if (word) params.set("w", word);
  const q = params.toString();
  return `#/${route.page === "today" ? "" : route.page}${q ? `?${q}` : ""}`;
}

let loc: Location = typeof location !== "undefined" ? parse(location.hash) : { route: { page: "today" }, word: null };
let latestHref = href(loc.route, loc.word);
const subs = new Set<() => void>();

function commit(next: Location) {
  loc = next;
  subs.forEach((f) => f());
}

function syncLocation() {
  const next = parse(location.hash);
  const nextHref = href(next.route, next.word);
  if (nextHref === latestHref) return;
  latestHref = nextHref;
  // Instant synchronous commit: primary tabs switch immediately with zero
  // full-screen ViewTransition crossfade/ghosting; secondary routes animate
  // inside App Shell via Motion.
  commit(next);
}

if (typeof window !== "undefined") {
  window.addEventListener("hashchange", syncLocation);
  window.addEventListener("popstate", syncLocation);
}

export const useLocation = () =>
  useSyncExternalStore(
    (f) => {
      subs.add(f);
      return () => subs.delete(f);
    },
    () => loc,
  );

export function go(route: Route, word?: string | null, replace = false) {
  const h = href(route, word);
  latestHref = h;
  if (replace) history.replaceState(null, "", h);
  else history.pushState(null, "", h);
  commit(parse(h));
}

export const openWord = (id: string) => go(loc.route, id);
export const closeWord = () => go(loc.route, null);
export const currentLocation = () => loc;
