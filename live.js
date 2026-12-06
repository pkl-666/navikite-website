const SUPABASE_URL = "https://mqyvnapgxytypdywcnyr.supabase.co";
const SUPABASE_KEY = "sb_publishable_H0Ks40760ur08qWxvG-DOw_oMgXDuVa";
const token = new URLSearchParams(location.search).get("token");
let map;
let marker;
let latestPosition;
let expiresAt;
let expiryTimer;
let pollTimer;
let ageTimer;
let inFlight;
let ended = false;

const el = (id) => document.getElementById(id);
const messages = {
  retry: ["Could not load the position", "Retrying automatically."],
  invalid: ["This tracking link is invalid", "Check that you opened the full link."],
  expired: ["This tracking link has expired", "Ask the sender for a new link."],
  stopped: ["Live sharing has ended", "The sender stopped sharing or replaced this link."],
  unavailable: ["This tracking link is no longer available", "It may have expired or been withdrawn."]
};

function showMessage(state) {
  const [title, detail] = messages[state];
  el("loading").hidden = true;
  el("error-title").textContent = title;
  el("error-detail").textContent = detail;
  el("error").hidden = false;
}

function endSharing(state) {
  ended = true;
  clearInterval(pollTimer);
  clearInterval(ageTimer);
  clearTimeout(expiryTimer);
  inFlight?.abort();
  latestPosition = undefined;
  expiresAt = undefined;
  map?.remove();
  map = marker = undefined;
  for (const id of ["live-person", "live-age", "live-map-age"]) el(id).textContent = "";
  el("live-status").hidden = true;
  el("live-content").hidden = true;
  showMessage(state);
}

function checkExpiry() {
  if (!ended && expiresAt !== undefined && Date.now() >= expiresAt) endSharing("expired");
}

function trackExpiry(value) {
  expiresAt = value;
  clearTimeout(expiryTimer);
  // Keep the delay in the range supported by browser timers.
  expiryTimer = setTimeout(() => {
    checkExpiry();
    if (!ended) trackExpiry(value);
  }, Math.max(0, Math.min(value - Date.now(), 2147483647)));
}

const relativeTime = (value) => {
  if (!value) return "No position";
  const seconds = Math.max(0, Math.round((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3600)}h ago`;
};

async function fetchPosition(signal) {
  const response = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_community_live_share`, {
    method: "POST",
    headers: { "apikey": SUPABASE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ p_token: token }),
    cache: "no-store",
    signal
  });
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    throw new Error("Temporary request failure");
  }
  if (!response.ok) return { state: "unavailable" };
  const rows = await response.json();
  if (!Array.isArray(rows)) return { state: "unavailable" };
  if (!rows.length) return { state: expiresAt === undefined ? "unavailable" : "stopped" };
  const position = rows[0];
  if (!position || typeof position !== "object") return { state: "unavailable" };
  const deadline = Date.parse(position.share_expires_at);
  if (!Number.isFinite(deadline)) return { state: "unavailable" };
  if (Date.now() >= deadline) return { state: "expired" };
  // The RPC's left join returns null coordinates after the sender stops sharing.
  if (position.latitude === null && position.longitude === null) return { state: "stopped" };
  if (!Number.isFinite(position.latitude) || Math.abs(position.latitude) > 90 ||
      !Number.isFinite(position.longitude) || Math.abs(position.longitude) > 180 ||
      !Number.isFinite(Date.parse(position.location_updated_at))) return { state: "unavailable" };
  return { position, deadline };
}

function showPosition(position) {
  latestPosition = position;
  el("loading").hidden = true;
  el("error").hidden = true;
  el("live-status").hidden = true;
  el("live-content").hidden = false;
  el("live-person").textContent = position.author_name;
  const point = [position.latitude, position.longitude];
  if (!map) {
    map = L.map("live-map", { zoomControl: true }).setView(point, 12);
    L.tileLayer("https://cache.kartverket.no/v1/wmts/1.0.0/toporaster/default/webmercator/{z}/{y}/{x}.png", {
      maxZoom: 18, attribution: "© Kartverket"
    }).addTo(map);
    marker = L.marker(point, {
      icon: L.divIcon({ className: "", html: '<div class="live-marker"></div>', iconSize: [24,24], iconAnchor: [12,12] })
    }).addTo(map);
  } else {
    marker.setLatLng(point);
  }
  updateAge();
}

function updateAge() {
  const value = latestPosition?.location_updated_at;
  if (!value) return;
  const age = Math.max(0, (Date.now() - new Date(value).getTime()) / 1000);
  const state = age >= 600 ? "stale" : age >= 120 ? "delayed" : "fresh";
  const text = relativeTime(value);
  el("live-age").textContent = `Updated ${text}`;
  el("live-age").className = `live-age ${state}`;
  el("live-map-age").textContent = `Position updated ${text}`;
  el("live-map-age").className = `live-map-age ${state}`;
  const markerElement = marker?.getElement()?.querySelector(".live-marker");
  if (markerElement) markerElement.className = `live-marker ${state}`;
}

async function refresh() {
  checkExpiry();
  if (ended || inFlight) return;
  const controller = new AbortController();
  inFlight = controller;
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const result = await fetchPosition(controller.signal);
    checkExpiry();
    if (ended) return;
    if (result.state) {
      endSharing(result.state);
      return;
    }
    trackExpiry(result.deadline);
    showPosition(result.position);
  } catch (error) {
    checkExpiry();
    if (ended) return;
    if (error instanceof SyntaxError) {
      endSharing("unavailable");
    } else if (latestPosition) {
      el("live-status").hidden = false;
      updateAge();
    } else {
      showMessage("retry");
    }
  } finally {
    clearTimeout(timeout);
    inFlight = undefined;
  }
}

if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(token ?? "")) {
  endSharing("invalid");
} else {
  pollTimer = setInterval(refresh, 20000);
  ageTimer = setInterval(() => {
    checkExpiry();
    updateAge();
  }, 1000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refresh();
  });
  window.addEventListener("online", refresh);
  refresh();
}
