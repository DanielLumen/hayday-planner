"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const {
  createServer,
  ensureDataFile,
  isAllowedHost,
  isSameOrigin,
  loadData,
  parseStoredData,
  revisionForData,
  resolveStaticPath,
  validateIncoming,
} = require("../server");

const root = path.resolve(__dirname, "..");
assert.equal(resolveStaticPath("/"), path.join(root, "index.html"));
assert.equal(resolveStaticPath("/icons/wheat.png"), path.join(root, "icons", "wheat.png"));
assert.equal(resolveStaticPath("/icons/gold_voucher.webp"), path.join(root, "icons", "gold_voucher.webp"));
assert.equal(resolveStaticPath("/planner-core.js"), path.join(root, "planner-core.js"));
assert.equal(resolveStaticPath("/catalog-migration.js"), path.join(root, "catalog-migration.js"));
assert.equal(resolveStaticPath("/icon-status.js"), path.join(root, "icon-status.js"));
assert.equal(resolveStaticPath("/item-image-store.js"), path.join(root, "item-image-store.js"));
assert.equal(resolveStaticPath("/vendor/pinyin-pro.js"), path.join(root, "vendor", "pinyin-pro.js"));
assert.equal(resolveStaticPath("/public-data.json"), path.join(root, "public-data.json"));
assert.equal(fs.existsSync(resolveStaticPath("/vendor/pinyin-pro.js")), true);
assert.equal(resolveStaticPath("/catalog-mapping.html"), null);
assert.equal(resolveStaticPath("/catalog-mapping.css"), null);
assert.equal(resolveStaticPath("/catalog-mapping.js"), null);
assert.equal(resolveStaticPath("/catalog-mapping-data.js"), null);
assert.equal(resolveStaticPath("/catalog-id-image-mapping.json"), null);
assert.equal(resolveStaticPath("/catalog-reference.json"), null);
assert.equal(resolveStaticPath("/catalog-local-base.json"), null);
assert.equal(resolveStaticPath("/node_modules/pinyin-pro/dist/index.js"), null);
assert.equal(resolveStaticPath("/../package.json"), null);
assert.equal(resolveStaticPath("/%2e%2e/package.json"), null);
assert.equal(resolveStaticPath("/.git/config"), null);
assert.equal(resolveStaticPath("/backup/hayday_backup_2026-07-11.json"), null);
assert.equal(resolveStaticPath("/package.json"), null);
assert.equal(resolveStaticPath("/data.json"), null);
const publicData = loadData(path.join(root, "public-data.json"));
assert.equal(Object.hasOwn(publicData, "hd_inv"), false);
assert.deepEqual(
  Object.keys(publicData).sort(),
  ["hd_checked", "hd_edits", "hd_filter_order", "hd_item_orders", "hd_order"],
);
assert.deepEqual(parseStoredData(Buffer.from("\ufeff{\"hd_inv\":\"{}\"}")), { hd_inv: "{}" });
assert.throws(() => parseStoredData("[]"), /JSON object/);
assert.throws(() => parseStoredData("not json"), SyntaxError);

assert.equal(validateIncoming({ hd_inv: "{}", hd_edits: "{}" }), true);
assert.equal(validateIncoming({ config: "{}" }), false);
assert.equal(validateIncoming({ hd_inv: {} }), false);
assert.equal(validateIncoming([]), false);
assert.equal(revisionForData({ hd_inv: "{}" }), revisionForData({ hd_inv: "{}" }));

const seedDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hayday-server-seed-test-"));
const seededDataFile = path.join(seedDirectory, "data.json");
assert.equal(ensureDataFile(seededDataFile), true);
assert.deepEqual(loadData(seededDataFile), publicData);
assert.equal(ensureDataFile(seededDataFile), false);
fs.rmSync(seedDirectory, { recursive: true, force: true });

assert.equal(isSameOrigin({ headers: { host: "127.0.0.1:4173" } }), true);
assert.equal(
  isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173" } }),
  true,
);
assert.equal(
  isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "https://example.com" } }),
  false,
);
assert.equal(isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "https://127.0.0.1:4173" } }), false);
assert.equal(isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4174" } }), false);
assert.equal(isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "null" } }), false);
assert.equal(isSameOrigin({ headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173/path" } }), false);
for (const host of ["localhost:4173", "LOCALHOST:4173", "127.0.0.1:4173", "[::1]:4173"]) {
  assert.equal(isAllowedHost({ headers: { host } }, 4173), true);
}
for (const host of ["attacker.example:4173", "localhost.evil:4173", "localhost:4174", "127.0.0.2:4173", "127.1:4173", "2130706433:4173", "user@localhost:4173", "", "localhost"]) {
  assert.equal(isAllowedHost({ headers: { host } }, 4173), false);
}
assert.equal(isAllowedHost({ headers: { host: "localhost" } }, 80), true);

function rawRequest(port, urlPath, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: "127.0.0.1", port, path: urlPath,
      method: body == null ? "GET" : "POST", headers,
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({
        status: response.statusCode, headers: response.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}

async function testRevisionProtectedSave() {
  const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "hayday-server-test-"));
  const tempDataFile = path.join(tempDirectory, "data.json");
  const original = { hd_inv: '{"wheat":{"n":20}}', hd_edits: '{"mod":{"bread":{}}}' };
  fs.writeFileSync(tempDataFile, `${JSON.stringify(original, null, 2)}\n`, "utf8");
  const server = createServer({ dataFile: tempDataFile });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/save`;
    const webpResponse = await fetch(`http://127.0.0.1:${server.address().port}/icons/gold_voucher.webp`);
    assert.equal(webpResponse.status, 200);
    assert.equal(webpResponse.headers.get("content-type"), "image/webp");
    const publicDataResponse = await fetch(`http://127.0.0.1:${server.address().port}/public-data.json`);
    assert.equal(publicDataResponse.status, 200);
    assert.equal(Object.hasOwn(await publicDataResponse.json(), "hd_inv"), false);
    const privateDataResponse = await fetch(`http://127.0.0.1:${server.address().port}/data.json`);
    assert.equal(privateDataResponse.status, 403);
    const firstRead = await fetch(url);
    const firstRevision = firstRead.headers.get("x-hayday-revision");
    assert.equal(firstRead.status, 200);
    assert.equal(firstRead.headers.get("cache-control"), "no-store");
    assert.equal(firstRevision, revisionForData(original));

    const listeningPort = server.address().port;
    for (const urlPath of ["/api/save", "/", "/public-data.json"]) {
      const rebindingRead = await rawRequest(listeningPort, urlPath, {
        Host: `attacker.example:${listeningPort}`, Origin: `http://attacker.example:${listeningPort}`,
      });
      assert.equal(rebindingRead.status, 403, `DNS-rebinding Host accepted for ${urlPath}`);
      assert.equal(rebindingRead.headers["x-hayday-revision"], undefined);
    }
    const rebindingSave = await rawRequest(listeningPort, "/api/save", {
      Host: `attacker.example:${listeningPort}`, Origin: `http://attacker.example:${listeningPort}`,
      "Content-Type": "application/json", "If-Match": `"${firstRevision}"`,
    }, JSON.stringify({ hd_inv: '{"wheat":{"n":9999}}' }));
    assert.equal(rebindingSave.status, 403);
    assert.deepEqual(loadData(tempDataFile), original);

    for (const origin of [`https://127.0.0.1:${listeningPort}`, `http://127.0.0.1:${listeningPort + 1}`, "null", "https://example.com"]) {
      const crossedRead = await rawRequest(listeningPort, "/api/save", { Origin: origin });
      assert.equal(crossedRead.status, 403);
      const crossedSave = await rawRequest(listeningPort, "/api/save", {
        Origin: origin, "Content-Type": "application/json", "If-Match": `"${firstRevision}"`,
      }, JSON.stringify({ hd_inv: '{"wheat":{"n":0}}' }));
      assert.equal(crossedSave.status, 403);
    }
    const cliRead = await rawRequest(listeningPort, "/api/save", { Host: `localhost:${listeningPort}` });
    assert.equal(cliRead.status, 200, "Same-machine CLI read without Origin must remain available");
    const sameOriginRead = await rawRequest(listeningPort, "/api/save", {
      Host: `localhost:${listeningPort}`, Origin: `http://localhost:${listeningPort}`,
    });
    assert.equal(sameOriginRead.status, 200);
    const wrongHostPort = await rawRequest(listeningPort, "/api/save", { Host: `127.0.0.1:${listeningPort + 1}` });
    assert.equal(wrongHostPort.status, 403);

    const missingRevision = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ hd_inv: '{"wheat":{"n":0}}' }),
    });
    assert.equal(missingRevision.status, 428);
    assert.deepEqual(parseStoredData(fs.readFileSync(tempDataFile)), original);

    const accepted = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "If-Match": `"${firstRevision}"` },
      body: JSON.stringify({ hd_inv: '{"wheat":{"n":21}}' }),
    });
    const secondRevision = accepted.headers.get("x-hayday-revision");
    assert.equal(accepted.status, 200);
    assert.notEqual(secondRevision, firstRevision);

    const stale = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "If-Match": `"${firstRevision}"` },
      body: JSON.stringify({ hd_inv: '{"wheat":{"n":0}}' }),
    });
    assert.equal(stale.status, 409);
    assert.equal(JSON.parse(parseStoredData(fs.readFileSync(tempDataFile)).hd_inv).wheat.n, 21);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tempDirectory, { recursive: true, force: true });
  }
}

testRevisionProtectedSave().then(() => console.log("server tests passed")).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
