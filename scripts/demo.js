// Console demo of the whole chain on the in-memory Hardhat network:  npx hardhat run scripts/demo.js
const { ethers } = require("hardhat");
const fs = require("fs");
const GRADE = ["-", "A", "B"];
const STATUS = ["Created", "Inspected", "Rejected", "InTransit", "InSilo", "AtMill", "Milled", "AtDistributor", "AtRetailer"];
const pct = (bp) => (Number(bp) / 100).toFixed(2) + " %";

async function main() {
  const [admin, f1, f2, insp, gw, tr, silo, mil, dist, ret, outsider] = await ethers.getSigners();
  const c = await (await ethers.getContractFactory("WheatSupplyChain")).deploy();
  const gasRows = [];
  const run = async (name, p) => { const rc = await (await p).wait(); gasRows.push({ Operation: name, Gas: Number(rc.gasUsed) }); return rc; };

  console.log("\n=== STEP 1: Admin registers users and roles ===");
  const people = [[f1, "Ramesh Patil", 2], [f2, "Suresh Jadhav", 2], [insp, "Quality Inspector", 3], [gw, "IoT Gateway", 4],
    [tr, "Transporter", 5], [silo, "Silo Operator", 6], [mil, "Miller", 7], [dist, "Distributor", 8], [ret, "Retailer", 9]];
  for (const [s, n, r] of people) await run(`registerUser (${n})`, c.registerUser(s.address, n, "Org", "Pune", r));
  console.table((await c.getUsers()).map((u) => ({ Name: u.name, Role: ["", "Admin", "Farmer", "Inspector", "Gateway", "Transporter", "Silo Operator", "Miller", "Distributor", "Retailer"][Number(u.role)], Active: u.active })));

  console.log("\n=== STEP 2: Farmers create batches, inspector tests moisture ===");
  const lots = [[f1, 6000, 1100], [f2, 3000, 1300], [f1, 1000, 1200], [f2, 2500, 1450]];
  const rows = [];
  for (const [f, kg, bp] of lots) {
    await run("createBatch", c.connect(f).createBatch(f.address, "Nashik", "Lokwan", kg));
    const id = Number(await c.batchCount());
    await run("inspectBatch", c.connect(insp).inspectBatch(id, kg, bp));
    const b = await c.getBatch(id);
    rows.push({ Batch: id, "Weight kg": kg, Moisture: pct(bp), Result: STATUS[Number(b.status)], Grade: GRADE[Number(b.grade)] });
  }
  console.table(rows);

  console.log("\n=== STEP 3: Transport and silo ===");
  for (const id of [1, 2, 3]) { await run("pickUp", c.connect(tr).pickUp(id, "MH-12-AB-1234")); await run("receiveAtSilo", c.connect(silo).receiveAtSilo(id)); }

  console.log("=== STEP 4: Blend 3 batches, mill, distribute ===");
  await run("blend (3 parents)", c.connect(silo).blend([1, 2, 3]));
  const child = Number(await c.batchCount());
  await run("receiveAtMill", c.connect(mil).receiveAtMill(child));
  await run("mill", c.connect(mil).mill(child, 7200));
  const flour = Number(await c.batchCount());
  await run("dispatchFlour", c.connect(mil).dispatchFlour(flour, dist.address));
  await run("dispatchToRetailer", c.connect(dist).dispatchToRetailer(flour, ret.address));

  console.log("\n=== STEP 5: Consumer trace of flour batch " + flour + " ===");
  const trace = async (id, d = 0) => {
    const b = await c.getBatch(id);
    console.log(`${"   ".repeat(d)}└─ #${id} ${b.isFlour ? "FLOUR" : b.isComposite ? "BLEND" : "GRAIN"} ${b.weightKg} kg, ${pct(b.moistureBP)}, Grade ${GRADE[Number(b.grade)]}, ${STATUS[Number(b.status)]}`);
    const [ps, ss] = await c.getProvenance(id);
    for (let i = 0; i < ps.length; i++) { console.log(`${"   ".repeat(d + 1)}(${Number(ss[i]) / 100} %)`); await trace(Number(ps[i]), d + 1); }
  };
  await trace(flour);

  console.log("\n=== STEP 6: Attacks (all must FAIL) ===");
  const attacks = [
    ["Outsider creates a batch", () => c.connect(outsider).createBatch(f1.address, "x", "y", 100)],
    ["Farmer inspects own batch", () => c.connect(f1).inspectBatch(1, 1, 1)],
    ["Transporter creates a user", () => c.connect(tr).registerUser(outsider.address, "X", "O", "L", 2)],
    ["Reuse blended parent #1", () => c.connect(silo).blend([1, 2])],
    ["Pick up a rejected batch #4", () => c.connect(tr).pickUp(4, "V")],
    ["Mill an already-milled batch", () => c.connect(mil).mill(child, 99999)],
  ];
  const at = [];
  for (const [n, fn] of attacks) {
    try { await fn(); at.push({ Attack: n, Result: "!! SUCCEEDED (BUG)" }); }
    catch (e) { at.push({ Attack: n, Result: "Rejected: " + (e.message.match(/'([^']+)'/)?.[1] || "reverted") }); }
  }
  console.table(at);
  console.log("\n=== GAS TABLE (local) ===");
  console.table(gasRows);
  fs.writeFileSync("results.json", JSON.stringify({ gasRows, attacks: at }, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
