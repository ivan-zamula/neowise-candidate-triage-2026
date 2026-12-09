import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { createTriageServer } from "../server.mjs";

export async function startTriageServer(options) {
  const server = createTriageServer(options);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

export function httpRequest(url, { method = "GET", body, rawBody } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = request(target, { method, headers: body === undefined && rawBody === undefined ? {} : { "Content-Type": "application/json" } }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body));
  });
}

export async function closeTriageServer(server) {
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}


test("AC-001..AC-003 return exact READY responses over HTTP", async (t) => {
  const { server, baseUrl } = await startTriageServer();
  t.after(() => closeTriageServer(server));

  const cases = [
    ["Когда доставка?", "delivery"],
    ["Какая цена?", "pricing"],
    ["Здравствуйте", "other"],
  ];
  for (const [text, topic] of cases) {
    const response = await httpRequest(`${baseUrl}/api/triage`, {
      method: "POST",
      body: { text },
    });
    assert.equal(response.status, 200, `HTTP status for ${text}`);
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.deepEqual(JSON.parse(response.body), {
      status: "ready",
      topic,
      draft: "Спасибо за обращение. Уточним детали заявки.",
    });
  }
});


function assertManual(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
  assert.deepEqual(JSON.parse(response.body), {
    status: "manual_review", topic: null, draft: null,
  });
}

for (const [criterion, marker] of [
  ["AC-005", "[timeout]"],
  ["AC-006", "[error]"],
  ["AC-007", "[bad-json]"],
  ["AC-008", "[bad-topic]"],
  ["AC-009", "[empty-draft]"],
]) {
  test(`${criterion}: real mock ${marker} returns exact MANUAL`, { timeout: 2000 }, async (t) => {
    const { server, baseUrl } = await startTriageServer();
    t.after(() => closeTriageServer(server));
    const started = performance.now();
    const response = await httpRequest(`${baseUrl}/api/triage`, {
      method: "POST", body: { text: marker },
    });
    const elapsed = performance.now() - started;
    assertManual(response);
    if (marker === "[timeout]") {
      t.diagnostic(`Full HTTP request: ${elapsed.toFixed(1)} ms`);
      // Local scheduling tolerance; the production model deadline remains 300 ms.
      assert.ok(elapsed >= 200 && elapsed <= 900, `Expected 200–900 ms, got ${elapsed} ms`);
    }
  });
}

for (const [label, value] of [
  ["null", null], ["array", []], ["missing both fields", {}],
  ["missing topic", { draft: "Draft" }],
  ["missing draft", { topic: "delivery" }],
  ...[null, 42, false, [], {}].map((draft) => [
    `non-string draft ${JSON.stringify(draft)}`, { topic: "delivery", draft },
  ]),
]) {
  test(`FR-002: ${label} returns exact MANUAL`, { timeout: 2000 }, async (t) => {
    const { server, baseUrl } = await startTriageServer({
      classify: async () => JSON.stringify(value),
    });
    t.after(() => closeTriageServer(server));
    assertManual(await httpRequest(`${baseUrl}/api/triage`, {
      method: "POST", body: { text: "Учебная заявка" },
    }));
  });
}

test("AC-005: nonsettling classify ignores cancellation but HTTP completes and signal is aborted",
  { timeout: 2000 }, async (t) => {
    let receivedSignal;
    const { server, baseUrl } = await startTriageServer({
      classify: (_text, { signal } = {}) => {
        receivedSignal = signal;
        return new Promise(() => {});
      },
    });
    t.after(() => closeTriageServer(server));
    assertManual(await httpRequest(`${baseUrl}/api/triage`, {
      method: "POST", body: { text: "Учебная заявка" },
    }));
    assert.ok(receivedSignal instanceof AbortSignal, "classify receives an AbortSignal");
    assert.equal(receivedSignal.aborted, true);
  });


for (const [criterion, bodies] of [
  ["AC-012", ['{"text":""}', '{"text":"   "}', '{"text":"\\n\\t"}', '{}']],
  ["AC-013", ['{"text":null}', '{"text":42}', '{"text":true}', '{"text":[]}', '{"text":{}}', 'null', '[]', '42', '"заявка"']],
  ["AC-014", ['{"text":', '']],
]) {
  for (const rawBody of bodies) {
    test(`${criterion}: raw body ${JSON.stringify(rawBody)} returns INVALID before classify`, async (t) => {
      let calls = 0;
      const { server, baseUrl } = await startTriageServer({
        classify: async () => {
          calls++;
          return JSON.stringify({ topic: "other", draft: "Draft" });
        },
      });
      t.after(() => closeTriageServer(server));
      const response = await httpRequest(`${baseUrl}/api/triage`, {
        method: "POST", rawBody,
      });
      assert.equal(response.status, 400);
      assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
      assert.deepEqual(JSON.parse(response.body), { status: "invalid_input" });
      assert.equal(calls, 0, "invalid input must never invoke classify");
    });
  }
}
