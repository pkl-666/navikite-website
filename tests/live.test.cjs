const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../live.js"), "utf8");
const now = Date.parse("2026-12-06T12:00:00Z");
const position = {
  author_name: "Test kiter", latitude: 60.18, longitude: 7.95,
  location_updated_at: new Date(now - 30000).toISOString(),
  share_expires_at: new Date(now + 60000).toISOString()
};
const response = (rows, status = 200) => ({ ok: status === 200, status, json: async () => rows });

function simulate(token = "01234567-0123-4123-8123-0123456789ab") {
  let clock = now;
  let removed = 0;
  const requests = [];
  const timers = new Map();
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { hidden: id !== "loading", textContent: "" });
    return elements.get(id);
  };
  const addTimer = (callback, ms) => {
    const key = Symbol();
    timers.set(key, { callback, ms });
    return key;
  };
  const context = vm.createContext({
    URLSearchParams, AbortController, location: { search: "?token=" + token },
    Date: class extends Date { static now() { return clock; } },
    document: { getElementById: element, addEventListener() {} },
    window: { addEventListener() {} },
    setTimeout: addTimer, setInterval: addTimer,
    clearTimeout: (key) => timers.delete(key), clearInterval: (key) => timers.delete(key),
    fetch: (_, { signal }) => new Promise((resolve, reject) => {
      requests.push({ resolve, reject, signal });
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
    L: {
      map: () => ({ setView() { return this; }, remove() { removed++; } }),
      tileLayer: () => ({ addTo() {} }),
      marker: () => ({ addTo() { return this; }, setLatLng() {}, getElement() {} }),
      divIcon() {}
    }
  });
  vm.runInContext(source, context);
  return {
    requests, timers, element, refresh: () => vm.runInContext("refresh()", context),
    stored: () => vm.runInContext("latestPosition", context),
    removed: () => removed, advance: (ms) => { clock += ms; },
    settle: () => new Promise(setImmediate)
  };
}

test("initial network failure retries; later failure keeps map, name and age", async () => {
  const app = simulate();
  app.requests[0].reject(new Error("offline"));
  await app.settle();
  assert.match(app.element("error-detail").textContent, /Retrying/);
  let pending = app.refresh();
  app.requests[1].resolve(response([position]));
  await pending;
  app.advance(10000);
  pending = app.refresh();
  app.requests[2].resolve(response([], 503));
  await pending;
  assert.equal(app.element("live-content").hidden, false);
  assert.equal(app.element("live-status").hidden, false);
  assert.equal(app.element("live-person").textContent, position.author_name);
  assert.equal(app.element("live-age").textContent, "Updated 40s ago");
  pending = app.refresh();
  app.requests[3].resolve(response([position]));
  await pending;
  assert.equal(app.element("live-status").hidden, true);
});

test("concurrent refreshes share one request; timeout allows a later retry", async () => {
  const app = simulate();
  await Promise.all([app.refresh(), app.refresh()]);
  assert.equal(app.requests.length, 1);
  [...app.timers.values()].find(({ ms }) => ms === 12000).callback();
  await app.settle();
  assert.equal(app.requests[0].signal.aborted, true);
  const retry = app.refresh();
  assert.equal(app.requests.length, 2);
  app.requests[1].resolve(response([position]));
  await retry;
});

for (const [label, rows] of [
  ["revoked", []],
  ["stopped", [{ ...position, latitude: null, longitude: null }]]
]) {
  test(label + " clears all position data and stops polling", async () => {
    const app = simulate();
    app.requests[0].resolve(response([position]));
    await app.settle();
    const pending = app.refresh();
    app.requests[1].resolve(response(rows));
    await pending;
    assert.equal(app.stored(), undefined);
    assert.equal(app.removed(), 1);
    assert.equal(app.element("live-content").hidden, true);
    assert.equal(app.element("live-map-age").textContent, "");
    assert.equal(app.element("live-person").textContent, "");
    assert.equal(app.element("error-title").textContent, "Live sharing has ended");
    await app.refresh();
    assert.equal(app.requests.length, 2);
  });
}

test("known expiry clears the map even offline and aborts the in-flight fetch", async () => {
  const app = simulate();
  app.requests[0].resolve(response([position]));
  await app.settle();
  const pending = app.refresh();
  app.advance(60000);
  [...app.timers.values()].find(({ ms }) => ms === 60000).callback();
  await pending;
  assert.equal(app.requests[1].signal.aborted, true);
  assert.equal(app.stored(), undefined);
  assert.equal(app.removed(), 1);
  assert.match(app.element("error-title").textContent, /expired/);
});

test("first empty response does not pretend to know why sharing ended", async () => {
  const app = simulate();
  app.requests[0].resolve(response([]));
  await app.settle();
  assert.equal(app.stored(), undefined);
  assert.match(app.element("error-title").textContent, /no longer available/);
});

test("an invalid token is never sent to the API", () => {
  const app = simulate("broken");
  assert.equal(app.requests.length, 0);
  assert.match(app.element("error-title").textContent, /invalid/);
});
