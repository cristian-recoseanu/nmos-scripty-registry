// Multi-instance test: two registries behind nginx sharing one ScyllaDB.
//
//   docker compose -f docker-compose-ha-test.yml up -d --build --wait
//   node ha-test/ha-test.mjs
//
// It checks what a single-instance test cannot: that state and events cross instances, that a
// registry can be stopped mid-run without clients losing the service, and that it can come back.
// Exits non-zero on the first failed check.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";

const LB = "http://127.0.0.1:18080";
const DIRECT = { "registry-1": "http://127.0.0.1:18081", "registry-2": "http://127.0.0.1:18082" };
const COMPOSE = ["compose", "-f", "docker-compose-ha-test.yml"];
const REG = "/x-nmos/registration/v1.3";
const QRY = "/x-nmos/query/v1.3";

let failed = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function check(name, ok, detail = "") {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
  if (!ok) failed++;
}
async function until(fn, ms = 10000, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      /* retry */
    }
    if (Date.now() > end) return null;
    await sleep(step);
  }
}
const j = (r) => r.json();
const docker = (...a) => execFileSync("docker", [...COMPOSE, ...a], { stdio: "pipe" }).toString();

const V = () => `${Math.floor(Date.now() / 1000)}:${Math.floor(Math.random() * 1e9)}`;
const nodeBody = (id, label) => ({
  id, version: V(), label, description: label, tags: {}, href: "http://127.0.0.1/", hostname: "ha",
  caps: {}, api: { versions: ["v1.3"], endpoints: [{ host: "127.0.0.1", port: 80, protocol: "http" }] },
  services: [], clocks: [], interfaces: [],
});
const register = (base, id, label) =>
  fetch(`${base}${REG}/resource`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "node", data: nodeBody(id, label) }),
  });
const heartbeat = (base, id) => fetch(`${base}${REG}/health/nodes/${id}`, { method: "POST" });
const getNode = (base, id) => fetch(`${base}${QRY}/nodes/${id}`);

async function subscribe() {
  const r = await fetch(`${LB}${QRY}/subscriptions`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ max_update_rate_ms: 100, persist: false, resource_path: "/nodes", params: {} }),
  });
  const sub = await r.json();
  const events = [];
  const ws = new WebSocket(sub.ws_href);
  const state = { events, closeCode: null, closed: false, ws };
  ws.on("message", (m) => {
    for (const e of JSON.parse(m.toString()).grain?.data ?? []) events.push(e);
  });
  ws.on("close", (code) => { state.closed = true; state.closeCode = code; });
  await new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); });
  return state;
}
// Nodes that are never heartbeated are (correctly) garbage-collected after 12 s, and this test runs longer
// than that. Keep every node it registers alive, through the load balancer.
const alive = new Set();
const keepAlive = setInterval(() => alive.forEach((id) => heartbeat(LB, id).catch(() => {})), 3000);
const track = (id) => (alive.add(id), id);
const sawNode = (s, id) => s.events.some((e) => (e.post ?? e.pre)?.id === id);

try {
  // ---- 1. a write on either instance is visible on both, and through the load balancer
  console.log("\n# state is shared");
  const a = track(randomUUID()), b = track(randomUUID());
  check("register via registry-1", (await register(DIRECT["registry-1"], a, "via-1")).status === 201);
  check("register via registry-2", (await register(DIRECT["registry-2"], b, "via-2")).status === 201);
  for (const [name, base] of Object.entries(DIRECT)) {
    for (const id of [a, b]) {
      const ok = await until(async () => (await getNode(base, id)).status === 200, 5000);
      check(`${name} serves node ${id.slice(0, 8)}`, !!ok);
    }
  }
  // Lists come from each instance's read model, which follows the change log (100 ms poll), so allow
  // a moment for it to catch up with a write made on the other instance.
  const listed = await until(async () => {
    const body = await j(await fetch(`${LB}${QRY}/nodes`));
    return [a, b].every((id) => body.some((n) => n.id === id));
  }, 5000);
  check("load balancer lists both nodes", !!listed);

  // ---- 2. heartbeat on one instance for a node registered on the other
  console.log("\n# heartbeats are shared");
  check("heartbeat for registry-1's node via registry-2", (await heartbeat(DIRECT["registry-2"], a)).status === 200);

  // ---- 3. events cross instances
  console.log("\n# events cross instances");
  const sub = await subscribe();
  check("subscription receives a SYNC with existing nodes", !!(await until(() => sawNode(sub, a) && sawNode(sub, b), 5000)));
  const c = track(randomUUID()), d = track(randomUUID());
  await register(DIRECT["registry-1"], c, "event-from-1");
  await register(DIRECT["registry-2"], d, "event-from-2");
  check("ADDED event for a write on registry-1", !!(await until(() => sawNode(sub, c), 5000)));
  check("ADDED event for a write on registry-2", !!(await until(() => sawNode(sub, d), 5000)));

  // ---- 4. stop an instance: clients keep working, sockets get a clean close
  console.log("\n# losing an instance");
  // Stop whichever registry holds the socket, so the close is actually observed.
  const logs = (n) => docker("logs", "--tail", "200", n);
  const holder = ["registry-1", "registry-2"].find((n) => /WebSocket attached/.test(logs(n)) && logs(n).includes(sub.ws.url.split("/").pop())) ?? "registry-1";
  const other = holder === "registry-1" ? "registry-2" : "registry-1";
  console.log(`  (socket is on ${holder}; stopping it)`);
  docker("stop", holder);
  check("client socket closed with 1001 (going away)", !!(await until(() => sub.closed, 5000)) && sub.closeCode === 1001, `code=${sub.closeCode}`);

  let failures = 0;
  const e = track(randomUUID());
  for (let i = 0; i < 20; i++) {
    const r = await fetch(`${LB}${QRY}/nodes`).catch(() => null);
    if (!r || r.status !== 200) failures++;
  }
  check("20 reads through the load balancer all succeed", failures === 0, `${failures} failed`);
  check("write through the load balancer succeeds", (await register(LB, e, "while-degraded")).status === 201);
  check("heartbeat through the load balancer succeeds", (await heartbeat(LB, a)).status === 200);

  const sub2 = await subscribe();
  check("a new subscription gets a SYNC from the survivor", !!(await until(() => sawNode(sub2, e) && sawNode(sub2, a), 5000)));
  const f = track(randomUUID());
  await register(DIRECT[other], f, "after-failover");
  check("and then live events", !!(await until(() => sawNode(sub2, f), 5000)));

  // ---- 5. the instance returns
  console.log("\n# instance returns");
  docker("start", holder);
  const healthy = await until(() => docker("ps", "--format", "{{.Service}} {{.Health}}", holder).includes("healthy"), 60000, 1000);
  check(`${holder} becomes healthy again`, !!healthy);
  const seen = await until(async () => (await getNode(DIRECT[holder], f)).status === 200, 10000);
  check(`${holder} serves what was written while it was down`, !!seen);
  const sub3 = await subscribe();
  const g = track(randomUUID());
  await register(DIRECT[holder], g, "from-returned");
  check("events flow after the instance returns", !!(await until(() => sawNode(sub3, g), 5000)));
  for (const s of [sub, sub2, sub3]) s.ws.terminate();
} catch (err) {
  console.error("\nUNEXPECTED ERROR", err);
  failed++;
}
clearInterval(keepAlive);
console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
