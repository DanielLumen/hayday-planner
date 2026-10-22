const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const base = __dirname;
const dataFile = path.join(base, "data.json");
const publicDataFile = path.join(base, "public-data.json");
const host = process.env.HOST || "127.0.0.1";
const port = Number(process.env.PORT || 4173);
const maxBodySize = 2 * 1024 * 1024;
const publicFiles = new Set([
  "index.html",
  "planner-core.js",
  "catalog-migration.js",
  "icon-status.js",
  "item-image-store.js",
  "public-data.json",
  "vendor/pinyin-pro.js",
]);

const contentTypes = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  png: "image/png",
  webp: "image/webp",
  svg: "image/svg+xml; charset=utf-8",
};

function send(res, status, body, headers) {
  res.writeHead(status, headers);
  res.end(body);
}

function parseStoredData(raw) {
  let bytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf-8");
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) bytes = bytes.slice(3);
  const data = JSON.parse(bytes.toString("utf-8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("data file must contain a JSON object");
  }
  return data;
}

function loadData(file = dataFile) {
  try {
    return parseStoredData(fs.readFileSync(file));
  } catch (error) {
    error.status = 500;
    throw error;
  }
}

function saveData(obj, file = dataFile) {
  const tempFile = `${file}.tmp`;
  fs.writeFileSync(tempFile, `${JSON.stringify(obj, null, 2)}\n`, "utf-8");
  fs.renameSync(tempFile, file);
}

function ensureDataFile(file = dataFile, seedFile = publicDataFile) {
  if (fs.existsSync(file)) return false;
  const seed = fs.existsSync(seedFile) ? loadData(seedFile) : {};
  saveData(seed, file);
  return true;
}

function revisionForData(data) {
  return crypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on("data", (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > maxBodySize) {
        settled = true;
        const error = new Error("request body too large");
        error.status = 413;
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!settled) resolve(Buffer.concat(chunks).toString("utf-8"));
    });
    req.on("error", (error) => {
      if (!settled) reject(error);
    });
  });
}

function resolveStaticPath(urlPath) {
  let pathname;
  try {
    pathname = decodeURIComponent(urlPath.split("?")[0]);
  } catch {
    return null;
  }

  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const isIcon = /^icons\/[a-z0-9_]+\.(?:png|webp)$/.test(relative);
  if (!publicFiles.has(relative) && !isIcon) return null;
  return path.join(base, relative);
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const supplied = new URL(origin);
    const protocol = req.socket?.encrypted ? "https:" : "http:";
    const expected = new URL(`${protocol}//${req.headers.host}`);
    return (
      supplied.origin === expected.origin &&
      supplied.pathname === "/" &&
      !supplied.search &&
      !supplied.hash &&
      !supplied.username &&
      !supplied.password
    );
  } catch {
    return false;
  }
}

function isAllowedHost(req, listeningPort) {
  // Host is attacker-controlled. Origin equality alone does not prevent DNS
  // rebinding, where an external hostname resolves to this loopback service.
  const match = /^(localhost|127\.0\.0\.1|\[::1\])(?::([0-9]+))?$/i.exec(req.headers.host || "");
  if (!match || !Number.isInteger(listeningPort)) return false;
  const requestedPort = match[2] ? Number(match[2]) : 80;
  return requestedPort === listeningPort;
}

function validateIncoming(incoming) {
  return Boolean(
    incoming &&
      typeof incoming === "object" &&
      !Array.isArray(incoming) &&
      Object.entries(incoming).every(
        ([key, value]) => /^hd_[a-z0-9_]+$/.test(key) && typeof value === "string",
      ),
  );
}

async function handleSave(req, res, storageFile) {
  if (req.method === "GET") {
    try {
      const data = loadData(storageFile);
      send(res, 200, JSON.stringify(data), {
        "Content-Type": "application/json; charset=utf-8",
        "X-Hayday-Revision": revisionForData(data),
      });
    } catch (error) {
      send(res, 500, `err:${error.message}`, {
        "Content-Type": "text/plain; charset=utf-8",
      });
    }
    return;
  }

  if (req.method !== "POST") {
    send(res, 405, "method not allowed", {
      "Content-Type": "text/plain; charset=utf-8",
      Allow: "GET, POST, OPTIONS",
    });
    return;
  }

  try {
    if ((req.headers["content-type"] || "").split(";")[0] !== "application/json") {
      const error = new Error("content type must be application/json");
      error.status = 415;
      throw error;
    }

    if (!isSameOrigin(req)) {
      const error = new Error("cross-origin save is not allowed");
      error.status = 403;
      throw error;
    }

    const incoming = JSON.parse(await readBody(req));
    if (!validateIncoming(incoming)) {
      throw new Error("payload contains an unsupported key or value");
    }
    const current = loadData(storageFile);
    const currentRevision = revisionForData(current);
    const expectedRevision = String(req.headers["if-match"] || "").replace(/^W\//, "").replace(/^"|"$/g, "");
    if (!expectedRevision) {
      const error = new Error("save requires a base revision");
      error.status = 428;
      throw error;
    }
    if (expectedRevision !== currentRevision) {
      const error = new Error("data changed since it was loaded");
      error.status = 409;
      throw error;
    }
    const next = { ...current, ...incoming };
    saveData(next, storageFile);
    send(res, 200, JSON.stringify({ ok: true }), {
      "Content-Type": "application/json; charset=utf-8",
      "X-Hayday-Revision": revisionForData(next),
    });
  } catch (error) {
    send(res, error.status || 400, `err:${error.message}`, {
      "Content-Type": "text/plain; charset=utf-8",
    });
  }
}

function handleStatic(req, res, urlPath) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    send(res, 405, "method not allowed", {
      "Content-Type": "text/plain; charset=utf-8",
      Allow: "GET, HEAD",
    });
    return;
  }

  const file = resolveStaticPath(urlPath);
  if (!file) {
    send(res, 403, "403", { "Content-Type": "text/plain; charset=utf-8" });
    return;
  }

  fs.readFile(file, (error, data) => {
    if (error) {
      send(res, 404, "404", { "Content-Type": "text/plain; charset=utf-8" });
      return;
    }

    const ext = path.extname(file).slice(1);
    const headers = {
      "Content-Type": contentTypes[ext] || "text/plain; charset=utf-8",
      "Cache-Control": /^(?:png|webp)$/.test(ext) ? "public, max-age=86400" : "no-cache",
    };
    send(res, 200, req.method === "HEAD" ? "" : data, headers);
  });
}

function createServer(options = {}) {
  const storageFile = options.dataFile || dataFile;
  ensureDataFile(storageFile, options.seedFile || publicDataFile);
  const server = http.createServer((req, res) => {
    const address = server.address();
    if (!isAllowedHost(req, address && address.port)) {
      send(res, 403, "invalid host", { "Content-Type": "text/plain; charset=utf-8" });
      return;
    }
    const urlPath = req.url || "/";

    if (urlPath.split("?")[0] === "/api/save") {
      res.setHeader("Cache-Control", "no-store");
      if (!isSameOrigin(req)) {
        send(res, 403, "cross-origin request is not allowed", {
          "Content-Type": "text/plain; charset=utf-8",
        });
        return;
      }
      handleSave(req, res, storageFile);
      return;
    }

    handleStatic(req, res, urlPath);
  });
  return server;
}

function start() {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`invalid PORT: ${process.env.PORT}`);
  }

  const server = createServer();

  server.on("error", (error) => {
    console.error(`server failed: ${error.message}`);
    process.exit(1);
  });

  server.listen(port, host, () => {
    console.log(`ready on http://${host}:${port}`);
  });
}

if (require.main === module) {
  start();
}

module.exports = {
  createServer,
  ensureDataFile,
  isAllowedHost,
  isSameOrigin,
  loadData,
  parseStoredData,
  revisionForData,
  resolveStaticPath,
  validateIncoming,
};
