const { expect } = require("chai");
const { ethers } = require("hardhat");

// Role numbers (must match the enum in the contract)
const R = { Admin: 1, Farmer: 2, Inspector: 3, Gateway: 4, Transporter: 5, Silo: 6, Miller: 7, Distributor: 8, Retailer: 9 };
// Status numbers
const S = { Created: 0, Inspected: 1, Rejected: 2, InTransit: 3, InSilo: 4, AtMill: 5, Milled: 6, AtDistributor: 7, AtRetailer: 8 };
const DENIED = "Role not allowed for this action";

describe("WheatSupplyChain (role-based)", function () {
  let c, admin, farmer1, farmer2, inspector, gateway, transporter, silo, miller, distributor, retailer, outsider;

  beforeEach(async () => {
    [admin, farmer1, farmer2, inspector, gateway, transporter, silo, miller, distributor, retailer, outsider] =
      await ethers.getSigners();
    c = await (await ethers.getContractFactory("WheatSupplyChain")).deploy();
    const reg = (w, n, role) => c.registerUser(w.address, n, "Org", "Pune", role);
    await reg(farmer1, "Ramesh Patil", R.Farmer);
    await reg(farmer2, "Suresh Jadhav", R.Farmer);
    await reg(inspector, "Inspector", R.Inspector);
    await reg(gateway, "IoT Gateway", R.Gateway);
    await reg(transporter, "Transporter", R.Transporter);
    await reg(silo, "Silo Op", R.Silo);
    await reg(miller, "Miller", R.Miller);
    await reg(distributor, "Distributor", R.Distributor);
    await reg(retailer, "Retailer", R.Retailer);
  });

  // helpers ------------------------------------------------------------
  const create = (f = farmer1, kg = 1000) => c.connect(f).createBatch(f.address, "Nashik", "Lokwan", kg);
  async function toSilo(kg, bp, f = farmer1) {
    await create(f, kg);
    const id = Number(await c.batchCount());
    await c.connect(inspector).inspectBatch(id, kg, bp);
    await c.connect(transporter).pickUp(id, "MH-12-AB-1234");
    await c.connect(silo).receiveAtSilo(id);
    return id;
  }
  async function toMill(kg = 10000, bp = 1100) {
    const id = await toSilo(kg, bp);
    await c.connect(miller).receiveAtMill(id);
    return id;
  }

  // =====================================================================
  describe("T1 User management (Admin)", () => {
    it("deployer is Admin", async () => {
      expect((await c.getUser(admin.address)).role).to.equal(R.Admin);
    });
    it("admin can register a new user", async () => {
      await c.registerUser(outsider.address, "New Farmer", "Org", "Nashik", R.Farmer);
      const u = await c.getUser(outsider.address);
      expect(u.name).to.equal("New Farmer");
      expect(u.active).to.equal(true);
    });
    it("non-admin cannot register users", async () => {
      await expect(c.connect(farmer1).registerUser(outsider.address, "X", "O", "L", R.Farmer)).to.be.revertedWith(DENIED);
    });
    it("same wallet cannot be registered twice", async () => {
      await expect(c.registerUser(farmer1.address, "Dup", "O", "L", R.Farmer)).to.be.revertedWith("User already registered");
    });
    it("role None is rejected", async () => {
      await expect(c.registerUser(outsider.address, "X", "O", "L", 0)).to.be.revertedWith("Choose a role");
    });
    it("getUsers lists everyone (10 users)", async () => {
      expect((await c.getUsers()).length).to.equal(10);
    });
    it("deactivated user loses all permissions", async () => {
      await c.setUserActive(farmer1.address, false);
      await expect(create(farmer1)).to.be.revertedWith(DENIED);
    });
    it("reactivated user works again", async () => {
      await c.setUserActive(farmer1.address, false);
      await c.setUserActive(farmer1.address, true);
      await create(farmer1);
      expect(await c.batchCount()).to.equal(1);
    });
    it("admin cannot deactivate own account", async () => {
      await expect(c.setUserActive(admin.address, false)).to.be.revertedWith("Admin cannot change own status");
    });
    it("non-admin cannot deactivate users", async () => {
      await expect(c.connect(farmer1).setUserActive(farmer2.address, false)).to.be.revertedWith(DENIED);
    });
  });

  // =====================================================================
  describe("T2 Batch creation (Admin or Farmer)", () => {
    it("farmer creates own batch", async () => {
      await create(farmer1, 5000);
      const b = await c.getBatch(1);
      expect(b.farmer).to.equal(farmer1.address);
      expect(b.status).to.equal(S.Created);
      expect(b.holder).to.equal(farmer1.address);
    });
    it("admin creates batch on behalf of a farmer", async () => {
      await c.createBatch(farmer2.address, "Pune", "Sharbati", 3000);
      expect((await c.getBatch(1)).farmer).to.equal(farmer2.address);
    });
    it("farmer cannot create batch for another farmer", async () => {
      await expect(c.connect(farmer1).createBatch(farmer2.address, "x", "y", 100)).to.be.revertedWith("Farmer can only create own batch");
    });
    it("admin cannot assign batch to a non-farmer", async () => {
      await expect(c.createBatch(miller.address, "x", "y", 100)).to.be.revertedWith("Target is not an active farmer");
    });
    it("other roles cannot create batches", async () => {
      for (const s of [inspector, gateway, transporter, silo, miller, distributor, retailer, outsider])
        await expect(c.connect(s).createBatch(farmer1.address, "x", "y", 100)).to.be.revertedWith(DENIED);
    });
    it("zero weight rejected", async () => {
      await expect(c.connect(farmer1).createBatch(farmer1.address, "x", "y", 0)).to.be.revertedWith("Weight must be > 0");
    });
  });

  // =====================================================================
  describe("T3 Inspection and quality gating", () => {
    beforeEach(async () => { await create(farmer1, 1000); });
    const inspect = (bp, kg = 1000) => c.connect(inspector).inspectBatch(1, kg, bp);

    it("11.50% -> Grade A", async () => { await inspect(1150); expect((await c.getBatch(1)).grade).to.equal(1); });
    it("12.00% -> Grade A (boundary)", async () => { await inspect(1200); expect((await c.getBatch(1)).grade).to.equal(1); });
    it("13.00% -> Grade B", async () => { await inspect(1300); expect((await c.getBatch(1)).grade).to.equal(2); });
    it("14.00% -> Grade B (boundary)", async () => { await inspect(1400); expect((await c.getBatch(1)).grade).to.equal(2); });
    it("14.01% -> Rejected and recorded on chain", async () => {
      await inspect(1401);
      const b = await c.getBatch(1);
      expect(b.status).to.equal(S.Rejected);
      expect(b.grade).to.equal(0);
    });
    it("rejected batch cannot be picked up", async () => {
      await inspect(1500);
      await expect(c.connect(transporter).pickUp(1, "V")).to.be.revertedWith("Batch not ready for pickup");
    });
    it("verified weight overrides farmer's declared weight", async () => {
      await inspect(1100, 950);
      expect((await c.getBatch(1)).weightKg).to.equal(950);
    });
    it("IoT gateway can also inspect", async () => {
      await c.connect(gateway).inspectBatch(1, 1000, 1100);
      expect((await c.getBatch(1)).status).to.equal(S.Inspected);
    });
    it("farmer cannot inspect own batch", async () => {
      await expect(c.connect(farmer1).inspectBatch(1, 1000, 1000)).to.be.revertedWith(DENIED);
    });
    it("batch cannot be inspected twice", async () => {
      await inspect(1100);
      await expect(inspect(1100)).to.be.revertedWith("Batch not awaiting inspection");
    });
  });

  // =====================================================================
  describe("T4 Custody chain and role separation", () => {
    it("full path Created -> Inspected -> InTransit -> InSilo -> AtMill", async () => {
      const id = await toMill();
      const b = await c.getBatch(id);
      expect(b.status).to.equal(S.AtMill);
      expect(b.holder).to.equal(miller.address);
    });
    it("history records every step with actor", async () => {
      const id = await toSilo(1000, 1100);
      const h = await c.getHistory(id);
      expect(h.length).to.equal(4);
      expect(h[0].actor).to.equal(farmer1.address);
      expect(h[1].actor).to.equal(inspector.address);
      expect(h[2].actor).to.equal(transporter.address);
      expect(h[3].actor).to.equal(silo.address);
    });
    it("cannot skip inspection (pickUp on Created batch)", async () => {
      await create();
      await expect(c.connect(transporter).pickUp(1, "V")).to.be.revertedWith("Batch not ready for pickup");
    });
    it("cannot skip transport (receive at silo)", async () => {
      await create();
      await c.connect(inspector).inspectBatch(1, 1000, 1100);
      await expect(c.connect(silo).receiveAtSilo(1)).to.be.revertedWith("Batch not in transit");
    });
    it("only transporter can pick up", async () => {
      await create();
      await c.connect(inspector).inspectBatch(1, 1000, 1100);
      await expect(c.connect(farmer1).pickUp(1, "V")).to.be.revertedWith(DENIED);
    });
    it("only silo operator can receive at silo", async () => {
      await create();
      await c.connect(inspector).inspectBatch(1, 1000, 1100);
      await c.connect(transporter).pickUp(1, "V");
      await expect(c.connect(miller).receiveAtSilo(1)).to.be.revertedWith(DENIED);
    });
    it("only miller can receive at mill", async () => {
      const id = await toSilo(1000, 1100);
      await expect(c.connect(silo).receiveAtMill(id)).to.be.revertedWith(DENIED);
    });
    it("unknown batch id rejected", async () => {
      await expect(c.connect(transporter).pickUp(99, "V")).to.be.revertedWith("Batch not found");
    });
  });

  // =====================================================================
  describe("T5 Mass-balance blending", () => {
    let a, b2, c3;
    beforeEach(async () => {
      a = await toSilo(6000, 1100);
      b2 = await toSilo(3000, 1300, farmer2);
      c3 = await toSilo(1000, 1200);
    });
    it("child weight = sum of parents", async () => {
      await c.connect(silo).blend([a, b2, c3]);
      expect((await c.getBatch(4)).weightKg).to.equal(10000);
    });
    it("shares are 60 / 30 / 10 % and total 10,000 bp", async () => {
      await c.connect(silo).blend([a, b2, c3]);
      const [p, s] = await c.getProvenance(4);
      expect(s.map(Number)).to.deep.equal([6000, 3000, 1000]);
      expect(s.reduce((x, y) => x + y, 0n)).to.equal(10000n);
      expect(p.map(Number)).to.deep.equal([a, b2, c3]);
    });
    it("shares sum to 10,000 even with awkward weights", async () => {
      const x = await toSilo(333, 1100), y = await toSilo(333, 1100), z = await toSilo(334, 1100);
      await c.connect(silo).blend([x, y, z]);
      const [, s] = await c.getProvenance(Number(await c.batchCount()));
      expect(s.reduce((p, q) => p + q, 0n)).to.equal(10000n);
    });
    it("composite moisture is weight-averaged (11.70%)", async () => {
      await c.connect(silo).blend([a, b2, c3]);
      expect((await c.getBatch(4)).moistureBP).to.equal(1170);
    });
    it("parents are marked consumed", async () => {
      await c.connect(silo).blend([a, b2]);
      expect((await c.getBatch(a)).consumed).to.equal(true);
    });
    it("needs at least 2 parents", async () => {
      await expect(c.connect(silo).blend([a])).to.be.revertedWith("Need at least 2 parents");
    });
    it("only silo operator can blend", async () => {
      await expect(c.connect(miller).blend([a, b2])).to.be.revertedWith(DENIED);
    });
    it("batch not yet in silo cannot be blended", async () => {
      await create(farmer1, 500);
      await expect(c.connect(silo).blend([a, 4])).to.be.revertedWith("Parent not in silo");
    });
    it("parent cannot be blended twice", async () => {
      await c.connect(silo).blend([a, b2]);
      await expect(c.connect(silo).blend([a, c3])).to.be.revertedWith("Parent already consumed");
    });
    it("same parent twice in one blend rejected", async () => {
      await expect(c.connect(silo).blend([a, a])).to.be.revertedWith("Duplicate parent");
    });
    it("consumed parent cannot go to mill", async () => {
      await c.connect(silo).blend([a, b2]);
      await expect(c.connect(miller).receiveAtMill(a)).to.be.revertedWith("Batch already consumed");
    });
  });

  // =====================================================================
  describe("T6 Milling and mass conservation", () => {
    it("flour links to grain with 100% share", async () => {
      const id = await toMill(10000, 1100);
      await c.connect(miller).mill(id, 7200);
      const fid = Number(await c.batchCount());
      const [p, s] = await c.getProvenance(fid);
      expect(p.map(Number)).to.deep.equal([id]);
      expect(s.map(Number)).to.deep.equal([10000]);
      const f = await c.getBatch(fid);
      expect(f.isFlour).to.equal(true);
      expect(f.status).to.equal(S.Milled);
    });
    it("flour mass cannot exceed grain mass", async () => {
      const id = await toMill(10000);
      await expect(c.connect(miller).mill(id, 10001)).to.be.revertedWith("Flour mass exceeds grain mass");
    });
    it("grain cannot be milled twice", async () => {
      const id = await toMill(10000);
      await c.connect(miller).mill(id, 7000);
      await expect(c.connect(miller).mill(id, 7000)).to.be.revertedWith("Batch already consumed");
    });
    it("only miller can mill", async () => {
      const id = await toMill(10000);
      await expect(c.connect(silo).mill(id, 7000)).to.be.revertedWith(DENIED);
    });
    it("must be received at mill first", async () => {
      const id = await toSilo(1000, 1100);
      await expect(c.connect(miller).mill(id, 500)).to.be.revertedWith("Batch not at mill");
    });
  });

  // =====================================================================
  describe("T7 Distribution to retailer", () => {
    let flour;
    beforeEach(async () => {
      const id = await toMill(10000);
      await c.connect(miller).mill(id, 7200);
      flour = Number(await c.batchCount());
    });
    it("flour goes miller -> distributor -> retailer", async () => {
      await c.connect(miller).dispatchFlour(flour, distributor.address);
      expect((await c.getBatch(flour)).holder).to.equal(distributor.address);
      await c.connect(distributor).dispatchToRetailer(flour, retailer.address);
      const f = await c.getBatch(flour);
      expect(f.status).to.equal(S.AtRetailer);
      expect(f.holder).to.equal(retailer.address);
    });
    it("target must really be a distributor", async () => {
      await expect(c.connect(miller).dispatchFlour(flour, retailer.address)).to.be.revertedWith("Target is not an active distributor");
    });
    it("target must really be a retailer", async () => {
      await c.connect(miller).dispatchFlour(flour, distributor.address);
      await expect(c.connect(distributor).dispatchToRetailer(flour, farmer1.address)).to.be.revertedWith("Target is not an active retailer");
    });
    it("distributor cannot dispatch flour still at the mill", async () => {
      await expect(c.connect(distributor).dispatchToRetailer(flour, retailer.address)).to.be.revertedWith("Flour not at distributor");
    });
    it("retailer cannot dispatch", async () => {
      await c.connect(miller).dispatchFlour(flour, distributor.address);
      await expect(c.connect(retailer).dispatchToRetailer(flour, retailer.address)).to.be.revertedWith(DENIED);
    });
    it("a deactivated distributor cannot receive flour", async () => {
      await c.setUserActive(distributor.address, false);
      await expect(c.connect(miller).dispatchFlour(flour, distributor.address)).to.be.revertedWith("Target is not an active distributor");
    });
  });

  // =====================================================================
  describe("T8 Audit events", () => {
    it("emits UserRegistered", async () => {
      await expect(c.registerUser(outsider.address, "N", "O", "L", R.Farmer)).to.emit(c, "UserRegistered");
    });
    it("emits BatchCreated and StatusChanged", async () => {
      await expect(create(farmer1, 1000)).to.emit(c, "BatchCreated").and.to.emit(c, "StatusChanged");
    });
    it("emits BatchInspected with accepted=false for wet grain", async () => {
      await create();
      await expect(c.connect(inspector).inspectBatch(1, 1000, 1500)).to.emit(c, "BatchInspected").withArgs(1, 1000, 1500, 0, false);
    });
  });

  // =====================================================================
  describe("T9 Documents (IPFS CID anchoring)", () => {
    const CID = "bafkreiem33vtlq5bfw7wneg7ovekmuxy454crt5poffcs36vejf4w7vvwm";
    beforeEach(async () => { await create(farmer1, 1000); });

    it("inspector can attach a lab report", async () => {
      await c.connect(inspector).attachDocument(1, CID, "Lab report", "report.pdf");
      const d = await c.getDocuments(1);
      expect(d.length).to.equal(1);
      expect(d[0].cid).to.equal(CID);
      expect(d[0].uploader).to.equal(inspector.address);
    });
    it("farmer can attach a photo to own batch", async () => {
      await c.connect(farmer1).attachDocument(1, CID, "Photo", "field.jpg");
      expect((await c.getDocuments(1)).length).to.equal(1);
    });
    it("current holder (transporter) can attach a delivery slip", async () => {
      await c.connect(inspector).inspectBatch(1, 1000, 1100);
      await c.connect(transporter).pickUp(1, "V");
      await c.connect(transporter).attachDocument(1, CID, "Delivery slip", "slip.png");
      expect((await c.getDocuments(1)).length).to.equal(1);
    });
    it("another farmer cannot attach to this batch", async () => {
      await expect(c.connect(farmer2).attachDocument(1, CID, "Photo", "x.jpg")).to.be.revertedWith("Not allowed to attach a document to this batch");
    });
    it("unregistered wallet cannot attach", async () => {
      await expect(c.connect(outsider).attachDocument(1, CID, "Photo", "x.jpg")).to.be.revertedWith(DENIED);
    });
    it("empty CID rejected", async () => {
      await expect(c.connect(inspector).attachDocument(1, "", "Photo", "x.jpg")).to.be.revertedWith("Invalid CID");
    });
    it("emits DocumentAttached", async () => {
      await expect(c.connect(inspector).attachDocument(1, CID, "Lab report", "r.pdf")).to.emit(c, "DocumentAttached");
    });
  });
});
