// WheatChain backend (one process):
//   1. serves the website            (frontend/)
//   2. SQL database  (sql.js / SQLite) kept in sync with blockchain events  -> fast queries + analytics
//   3. IPFS node     (Helia)           stores files; their CID is anchored on the blockchain
// The blockchain stays the single source of truth. The SQL database can be deleted and rebuilt at any time.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const chain = require("./chain.config.js");

const PORT = process.env.PORT || 3000;
const ROOT = path.join(__dirname, "frontend");
const DATA = path.join(__dirname, "data");
const DB_FILE = path.join(DATA, "wheat.db");
const MAX_UPLOAD = 10 * 1024 * 1024; // 10 MB
fs.mkdirSync(DATA, { recursive: true });

const TYPES = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".csv": "text/csv",
};

let db = null, SQL = null;
let ipfs = null, ipfsError = "not started";
let provider = null, contract = null, iface = null, cfg = null;
let lastBlock = -1, syncing = false, chainError = null, eventCount = 0;

// ---------------------------------------------------------------- SQL
function saveDb() { fs.writeFileSync(DB_FILE, Buffer.from(db.export())); }
function q(sql, params = []) {
  const st = db.prepare(sql);
  st.bind(params);
  const rows = [];
  while (st.step()) rows.push(st.getAsObject());
  st.free();
  return rows;
}
function createTables() {
  db.run(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
    CREATE TABLE IF NOT EXISTS users (wallet TEXT PRIMARY KEY, name TEXT, organisation TEXT, location TEXT, role INTEGER, role_name TEXT, active INTEGER, created INTEGER);
    CREATE TABLE IF NOT EXISTS batches (id INTEGER PRIMARY KEY, farmer TEXT, origin TEXT, variety TEXT, weight_kg INTEGER, moisture_bp INTEGER,
      grade INTEGER, status INTEGER, status_name TEXT, holder TEXT, is_composite INTEGER, is_flour INTEGER, consumed INTEGER, created INTEGER);
    CREATE TABLE IF NOT EXISTS parents (child INTEGER, parent INTEGER, share_bp INTEGER, PRIMARY KEY (child, parent));
    CREATE TABLE IF NOT EXISTS movements (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, status INTEGER, status_name TEXT, actor TEXT, note TEXT, block INTEGER, ts INTEGER);
    CREATE TABLE IF NOT EXISTS documents (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, cid TEXT, kind TEXT, name TEXT, uploader TEXT, block INTEGER, ts INTEGER);
    CREATE TABLE IF NOT EXISTS sensor_readings (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, sensor TEXT, value REAL, unit TEXT, ts INTEGER);`);
}
function resetTables() {
  for (const t of ["users", "batches", "parents", "movements", "documents"]) db.run(`DELETE FROM ${t}`);
  lastBlock = -1;
}

const ROLES = ["None", "Admin", "Farmer", "Quality Inspector", "IoT Gateway", "Transporter", "Silo Operator", "Miller", "Distributor", "Retailer"];
const STATUS = ["Created", "Inspected", "Rejected", "In Transit", "In Silo", "At Mill", "Milled", "At Distributor", "At Retailer"];

// ---------------------------------------------------------------- chain -> SQL indexer
async function syncChain() {
  if (syncing || !provider) return;
  syncing = true;
  try {
    const latest = await provider.getBlockNumber();
    if (latest < lastBlock) { resetTables(); }            // chain was reset
    if (latest === lastBlock) { chainError = null; return; }
    const logs = await provider.getLogs({ address: cfg.address, fromBlock: lastBlock + 1, toBlock: latest });
    const batchIds = new Set(), userAddrs = new Set(), blockTs = {};
    const ts = async (n) => (blockTs[n] ??= (await provider.getBlock(n)).timestamp);
    for (const l of logs) {
      let p; try { p = iface.parseLog({ topics: l.topics, data: l.data }); } catch (e) { continue; }
      if (!p) continue;
      eventCount++;
      const a = p.args;
      switch (p.name) {
        case "UserRegistered": case "UserStatusChanged": userAddrs.add(a.wallet); break;
        case "BatchCreated": case "BatchInspected": batchIds.add(Number(a.id)); break;
        case "StatusChanged":
          batchIds.add(Number(a.id));
          db.run("INSERT INTO movements (batch_id,status,status_name,actor,note,block,ts) VALUES (?,?,?,?,?,?,?)",
            [Number(a.id), Number(a.status), STATUS[Number(a.status)], a.actor, a.note, l.blockNumber, await ts(l.blockNumber)]);
          break;
        case "BatchBlended": batchIds.add(Number(a.childId)); a.parents.forEach((x) => batchIds.add(Number(x))); break;
        case "Milled": batchIds.add(Number(a.flourId)); batchIds.add(Number(a.sourceId)); break;
        case "DocumentAttached":
          db.run("INSERT INTO documents (batch_id,cid,kind,name,uploader,block,ts) VALUES (?,?,?,?,?,?,?)",
            [Number(a.id), a.cid, a.kind, a.name, a.uploader, l.blockNumber, await ts(l.blockNumber)]);
          break;
      }
    }
    for (const w of userAddrs) {
      const u = await contract.getUser(w);
      db.run("INSERT OR REPLACE INTO users VALUES (?,?,?,?,?,?,?,?)", [u.wallet, u.name, u.organisation, u.location, Number(u.role), ROLES[Number(u.role)], u.active ? 1 : 0, Number(u.createdAt)]);
    }
    for (const id of batchIds) {
      const b = await contract.getBatch(id);
      db.run("INSERT OR REPLACE INTO batches VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        [Number(b.id), b.farmer, b.origin, b.variety, Number(b.weightKg), Number(b.moistureBP), Number(b.grade), Number(b.status), STATUS[Number(b.status)],
          b.holder, b.isComposite ? 1 : 0, b.isFlour ? 1 : 0, b.consumed ? 1 : 0, Number(b.createdAt)]);
      const [ps, ss] = await contract.getProvenance(id);
      ps.forEach((x, i) => db.run("INSERT OR REPLACE INTO parents VALUES (?,?,?)", [Number(b.id), Number(x), Number(ss[i])]));
    }
    lastBlock = latest;
    db.run("INSERT OR REPLACE INTO meta VALUES ('last_block', ?)", [String(latest)]);
    if (logs.length) saveDb();
    chainError = null;
  } catch (e) {
    chainError = e.message;
  } finally { syncing = false; }
}

// ---------------------------------------------------------------- IPFS (Helia)
async function startIpfs() {
  try {
    const { createHelia } = await import("helia");
    const { unixfs } = await import("@helia/unixfs");
    const { FsBlockstore } = await import("blockstore-fs");
    const helia = await createHelia({ blockstore: new FsBlockstore(path.join(DATA, "ipfs-blocks")), libp2p: { peerDiscovery: [] } });
    ipfs = { helia, fs: unixfs(helia) };
    ipfsError = null;
    console.log("IPFS node ready (files are stored in data/ipfs-blocks).");
  } catch (e) {
    ipfsError = e.message;
    console.log("IPFS could not start (file attachments disabled):", e.message);
  }
}
// small index of uploaded files (CID -> size) so the dashboard can show counts
const IDX_FILE = path.join(DATA, "ipfs-files.json");
let ipfsIndex = {};
try { ipfsIndex = JSON.parse(fs.readFileSync(IDX_FILE, "utf8")); } catch (e) {}
function ipfsStats() {
  const v = Object.values(ipfsIndex);
  return { files: v.length, bytes: v.reduce((a, x) => a + x.size, 0) };
}

// ---------------------------------------------------------------- API helpers
const json = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on("data", (c) => { size += c.length; if (size > limit) { reject(new Error("File too large (max 10 MB)")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function analytics() {
  const grain = "is_composite=0 AND is_flour=0";
  return {
    gradeDistribution: q(`SELECT CASE WHEN status=2 THEN 'Rejected' WHEN grade=1 THEN 'Grade A' WHEN grade=2 THEN 'Grade B' ELSE 'Not inspected' END AS label,
        COUNT(*) AS batches, COALESCE(SUM(weight_kg),0) AS kg FROM batches WHERE ${grain} GROUP BY label ORDER BY label`),
    perFarmer: q(`SELECT COALESCE(u.name, b.farmer) AS farmer, COUNT(*) AS batches, SUM(b.weight_kg) AS kg,
        ROUND(AVG(CASE WHEN b.status>0 THEN b.moisture_bp END)/100.0,2) AS avg_moisture_pct, SUM(b.status=2) AS rejected
        FROM batches b LEFT JOIN users u ON u.wallet=b.farmer WHERE ${grain.replace(/is_/g, "b.is_")} GROUP BY b.farmer ORDER BY kg DESC`),
    perOrigin: q(`SELECT origin, COUNT(*) AS batches, SUM(weight_kg) AS kg, ROUND(AVG(CASE WHEN status>0 THEN moisture_bp END)/100.0,2) AS avg_moisture_pct
        FROM batches WHERE ${grain} GROUP BY origin ORDER BY kg DESC`),
    flourYield: q(`SELECT COALESCE(SUM(f.weight_kg),0) AS flour_kg, COALESCE(SUM(g.weight_kg),0) AS grain_kg,
        ROUND(100.0*SUM(f.weight_kg)/NULLIF(SUM(g.weight_kg),0),1) AS yield_pct
        FROM batches f JOIN parents p ON p.child=f.id JOIN batches g ON g.id=p.parent WHERE f.is_flour=1`)[0],
    stageSeconds: q(`SELECT status_name AS stage, COUNT(*) AS samples, ROUND(AVG(ts - prev),1) AS avg_seconds FROM
        (SELECT status_name, ts, LAG(ts) OVER (PARTITION BY batch_id ORDER BY id) AS prev FROM movements) WHERE prev IS NOT NULL GROUP BY status_name`),
    byStatus: q(`SELECT status_name AS status, COUNT(*) AS batches FROM batches WHERE consumed=0 GROUP BY status_name`),
  };
}

async function storageInfo() {
  const tables = {};
  for (const t of ["users", "batches", "parents", "movements", "documents", "sensor_readings"]) tables[t] = q(`SELECT COUNT(*) AS n FROM ${t}`)[0].n;
  let block = null; try { block = await provider.getBlockNumber(); } catch (e) {}
  let dbBytes = 0; try { dbBytes = fs.statSync(DB_FILE).size; } catch (e) {}
  return {
    blockchain: { network: "Ganache (chain id " + chain.CHAIN_ID + ")", contract: cfg && cfg.address, block, events_indexed: eventCount, error: chainError },
    sql: { engine: "SQLite (sql.js)", file: "data/wheat.db", bytes: dbBytes, tables, last_block_synced: lastBlock },
    ipfs: { enabled: !!ipfs, error: ipfsError, files: ipfsStats().files, bytes: ipfsStats().bytes, store: "data/ipfs-blocks" },
  };
}

async function handleApi(req, res, url) {
  const p = url.pathname;
  try {
    if (p === "/api/storage") return json(res, 200, await storageInfo());
    if (p === "/api/analytics") return json(res, 200, analytics());
    if (p === "/api/batches") {
      const st = url.searchParams.get("status");
      return json(res, 200, st !== null ? q("SELECT * FROM batches WHERE status=? ORDER BY id", [Number(st)]) : q("SELECT * FROM batches ORDER BY id"));
    }
    if (p === "/api/users") return json(res, 200, q("SELECT * FROM users"));
    let m = p.match(/^\/api\/batches\/(\d+)$/);
    if (m) return json(res, 200, { batch: q("SELECT * FROM batches WHERE id=?", [Number(m[1])])[0] || null, parents: q("SELECT * FROM parents WHERE child=?", [Number(m[1])]),
      movements: q("SELECT * FROM movements WHERE batch_id=? ORDER BY id", [Number(m[1])]), documents: q("SELECT * FROM documents WHERE batch_id=?", [Number(m[1])]) });
    if (p === "/api/sql" && req.method === "POST") {
      const body = JSON.parse((await readBody(req, 20000)).toString() || "{}");
      const sql = String(body.query || "").trim().replace(/;+\s*$/, "");
      if (!/^select\s/i.test(sql) || sql.includes(";")) return json(res, 400, { error: "Only a single SELECT statement is allowed here." });
      const st = db.prepare(sql); const rows = []; const cols = st.getColumnNames();
      while (st.step() && rows.length < 500) rows.push(st.get());
      st.free();
      return json(res, 200, { columns: cols, rows });
    }
    if (p === "/api/ipfs/upload" && req.method === "POST") {
      if (!ipfs) return json(res, 503, { error: "IPFS is not running: " + ipfsError });
      const buf = await readBody(req, MAX_UPLOAD);
      if (!buf.length) return json(res, 400, { error: "Empty file" });
      const cid = await ipfs.fs.addBytes(new Uint8Array(buf));
      await ipfs.helia.pins.add(cid);
      ipfsIndex[cid.toString()] = { size: buf.length, ts: Date.now() };
      fs.writeFileSync(IDX_FILE, JSON.stringify(ipfsIndex));
      return json(res, 200, { cid: cid.toString(), size: buf.length });
    }
    return json(res, 404, { error: "Unknown API route" });
  } catch (e) {
    return json(res, 500, { error: e.message });
  }
}

async function handleIpfs(req, res, url) {
  const cidStr = url.pathname.replace(/^\/ipfs\//, "");
  if (!ipfs) { res.writeHead(503); return res.end("IPFS is not running"); }
  try {
    const { CID } = await import("multiformats/cid");
    const cid = CID.parse(cidStr);
    const doc = q("SELECT name FROM documents WHERE cid=? LIMIT 1", [cidStr])[0];
    const ext = doc ? path.extname(doc.name).toLowerCase() : "";
    res.writeHead(200, { "Content-Type": TYPES[ext] || "application/octet-stream", "Content-Disposition": "inline", "Cache-Control": "public, max-age=31536000, immutable" });
    for await (const chunk of ipfs.fs.cat(cid)) res.write(chunk);
    res.end();
  } catch (e) {
    if (!res.headersSent) res.writeHead(404);
    res.end("File not found in this IPFS node");
  }
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === "/") p = "/index.html";
  const file = path.normalize(path.join(ROOT, p));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end("Forbidden"); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  });
}

// ---------------------------------------------------------------- start
async function main() {
  SQL = await require("sql.js")();
  db = fs.existsSync(DB_FILE) ? new SQL.Database(fs.readFileSync(DB_FILE)) : new SQL.Database();
  createTables();

  try {
    const txt = fs.readFileSync(path.join(ROOT, "config.js"), "utf8");
    cfg = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
    provider = new ethers.JsonRpcProvider(cfg.rpc, undefined, { staticNetwork: true });
    contract = new ethers.Contract(cfg.address, cfg.abi, provider);
    iface = contract.interface;
    const saved = q("SELECT v FROM meta WHERE k='contract'")[0];
    if (saved && saved.v !== cfg.address) { console.log("New contract detected: rebuilding SQL tables from the blockchain."); resetTables(); }
    db.run("INSERT OR REPLACE INTO meta VALUES ('contract', ?)", [cfg.address]);
    const lb = q("SELECT v FROM meta WHERE k='last_block'")[0];
    if (lb && lastBlock === -1 && (!saved || saved.v === cfg.address)) lastBlock = Number(lb.v);
    await syncChain();
    setInterval(syncChain, 1500);
  } catch (e) {
    console.log("Indexer not started (run npm start first so config.js exists):", e.message);
  }
  startIpfs();

  http.createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
    if (url.pathname.startsWith("/ipfs/")) return handleIpfs(req, res, url);
    return serveStatic(req, res, url);
  }).listen(PORT, () => console.log(`\n>>> Open this in your browser:  http://localhost:${PORT}\n`));
}
main();
