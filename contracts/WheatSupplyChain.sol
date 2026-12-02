// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title WheatSupplyChain
/// @notice Role-based wheat traceability: farm -> inspection -> transport -> silo -> blending
///         -> mill -> distributor -> retailer, with mass-balance provenance.
/// @dev Moisture is stored in basis points of percent (1150 = 11.50 %). Weight is in kg.
contract WheatSupplyChain {
    // ======================= TYPES =======================
    enum Role { None, Admin, Farmer, Inspector, Gateway, Transporter, SiloOperator, Miller, Distributor, Retailer }
    enum Status { Created, Inspected, Rejected, InTransit, InSilo, AtMill, Milled, AtDistributor, AtRetailer }
    enum Grade { None, A, B }   // A = Premium (<=12%), B = Standard (12-14%]

    struct User {
        address wallet;
        string name;
        string organisation;
        string location;
        Role role;
        bool active;
        uint256 createdAt;
    }

    struct Batch {
        uint256 id;
        address farmer;        // origin farmer (0x0 for blended / flour batches)
        string origin;         // field / village
        string variety;
        uint256 weightKg;
        uint256 moistureBP;
        Grade grade;
        Status status;
        address holder;        // who physically holds it now
        bool isComposite;
        bool isFlour;
        bool consumed;
        uint256 createdAt;
    }

    struct Movement {
        address actor;
        Status status;
        uint256 time;
        string note;
    }

    struct Document {
        string cid;        // IPFS content id (fingerprint of the file)
        string kind;       // e.g. Lab report, Photo, Weighbridge slip
        string name;       // original file name
        address uploader;
        uint256 time;
    }

    // ======================= CONSTANTS =======================
    uint256 public constant GRADE_A_MAX = 1200;
    uint256 public constant GRADE_B_MAX = 1400;
    uint256 public constant BASIS = 10000;

    // ======================= STORAGE =======================
    mapping(address => User) private users;
    address[] private userList;

    uint256 public batchCount;
    mapping(uint256 => Batch) private batches;
    mapping(uint256 => uint256[]) private parentIds;
    mapping(uint256 => uint256[]) private parentShareBP;
    mapping(uint256 => Movement[]) private history;
    mapping(uint256 => Document[]) private docs;

    // ======================= EVENTS =======================
    event UserRegistered(address indexed wallet, Role role, string name);
    event UserStatusChanged(address indexed wallet, bool active);
    event BatchCreated(uint256 indexed id, address indexed farmer, uint256 weightKg);
    event BatchInspected(uint256 indexed id, uint256 weightKg, uint256 moistureBP, Grade grade, bool accepted);
    event StatusChanged(uint256 indexed id, Status status, address indexed actor, string note);
    event BatchBlended(uint256 indexed childId, uint256[] parents, uint256[] sharesBP, uint256 totalKg);
    event DocumentAttached(uint256 indexed id, string cid, string kind, string name, address indexed uploader);
    event Milled(uint256 indexed flourId, uint256 indexed sourceId, uint256 flourKg);

    // ======================= ACCESS CONTROL =======================
    modifier onlyRole(Role r) {
        require(_roleOf(msg.sender) == r, "Role not allowed for this action");
        _;
    }
    modifier exists(uint256 id) {
        require(id > 0 && id <= batchCount, "Batch not found");
        _;
    }

    /// The deployer becomes the first Admin.
    constructor() {
        _addUser(msg.sender, "System Admin", "Administration", "Head Office", Role.Admin);
    }

    function _roleOf(address a) internal view returns (Role) {
        User storage u = users[a];
        return u.active ? u.role : Role.None;
    }

    function _addUser(address w, string memory n, string memory o, string memory l, Role r) internal {
        users[w] = User(w, n, o, l, r, true, block.timestamp);
        userList.push(w);
        emit UserRegistered(w, r, n);
    }

    function _log(uint256 id, Status s, string memory note) internal {
        history[id].push(Movement(msg.sender, s, block.timestamp, note));
        emit StatusChanged(id, s, msg.sender, note);
    }

    function _newBatch() internal returns (uint256 id, Batch storage b) {
        id = ++batchCount;
        b = batches[id];
        b.id = id;
        b.createdAt = block.timestamp;
    }

    // ======================= 1. USER MANAGEMENT (Admin) =======================
    function registerUser(
        address wallet, string calldata name, string calldata organisation,
        string calldata location, Role role
    ) external onlyRole(Role.Admin) {
        require(wallet != address(0), "Invalid wallet");
        require(role != Role.None, "Choose a role");
        require(users[wallet].role == Role.None, "User already registered");
        require(bytes(name).length > 0, "Name required");
        _addUser(wallet, name, organisation, location, role);
    }

    function setUserActive(address wallet, bool active) external onlyRole(Role.Admin) {
        require(users[wallet].role != Role.None, "User not found");
        require(wallet != msg.sender, "Admin cannot change own status");
        users[wallet].active = active;
        emit UserStatusChanged(wallet, active);
    }

    function getUser(address wallet) external view returns (User memory) { return users[wallet]; }

    function getUsers() external view returns (User[] memory list) {
        list = new User[](userList.length);
        for (uint256 i = 0; i < userList.length; i++) list[i] = users[userList[i]];
    }

    // ======================= 2. CREATE BATCH (Admin or Farmer) =======================
    function createBatch(
        address farmer, string calldata origin, string calldata variety, uint256 weightKg
    ) external returns (uint256 id) {
        Role r = _roleOf(msg.sender);
        require(r == Role.Admin || r == Role.Farmer, "Role not allowed for this action");
        if (r == Role.Farmer) require(farmer == msg.sender, "Farmer can only create own batch");
        require(_roleOf(farmer) == Role.Farmer, "Target is not an active farmer");
        require(weightKg > 0, "Weight must be > 0");

        Batch storage b;
        (id, b) = _newBatch();
        b.farmer = farmer;
        b.origin = origin;
        b.variety = variety;
        b.weightKg = weightKg;
        b.status = Status.Created;
        b.holder = farmer;
        _log(id, Status.Created, "Batch created at farm");
        emit BatchCreated(id, farmer, weightKg);
    }

    // ======================= 3. INSPECTION (Inspector or IoT Gateway) =======================
    function inspectBatch(uint256 id, uint256 verifiedWeightKg, uint256 moistureBP) external exists(id) {
        Role r = _roleOf(msg.sender);
        require(r == Role.Inspector || r == Role.Gateway, "Role not allowed for this action");
        Batch storage b = batches[id];
        require(b.status == Status.Created, "Batch not awaiting inspection");
        require(verifiedWeightKg > 0, "Weight must be > 0");

        b.weightKg = verifiedWeightKg;
        b.moistureBP = moistureBP;

        if (moistureBP > GRADE_B_MAX) {
            b.status = Status.Rejected;
            _log(id, Status.Rejected, "Rejected: moisture above 14%, drying required");
            emit BatchInspected(id, verifiedWeightKg, moistureBP, Grade.None, false);
        } else {
            b.grade = moistureBP <= GRADE_A_MAX ? Grade.A : Grade.B;
            b.status = Status.Inspected;
            _log(id, Status.Inspected, b.grade == Grade.A ? "Passed: Grade A" : "Passed: Grade B");
            emit BatchInspected(id, verifiedWeightKg, moistureBP, b.grade, true);
        }
    }

    // ======================= 4. TRANSPORT (Transporter) =======================
    function pickUp(uint256 id, string calldata vehicle) external onlyRole(Role.Transporter) exists(id) {
        Batch storage b = batches[id];
        require(b.status == Status.Inspected, "Batch not ready for pickup");
        b.status = Status.InTransit;
        b.holder = msg.sender;
        _log(id, Status.InTransit, string.concat("Picked up, vehicle ", vehicle));
    }

    // ======================= 5. SILO (Silo Operator) =======================
    function receiveAtSilo(uint256 id) external onlyRole(Role.SiloOperator) exists(id) {
        Batch storage b = batches[id];
        require(b.status == Status.InTransit, "Batch not in transit");
        b.status = Status.InSilo;
        b.holder = msg.sender;
        _log(id, Status.InSilo, "Received and stored in silo");
    }

    function blend(uint256[] calldata parents) external onlyRole(Role.SiloOperator) returns (uint256 childId) {
        uint256 n = parents.length;
        require(n >= 2, "Need at least 2 parents");

        uint256 total;
        uint256 moistureWeighted;
        for (uint256 i = 0; i < n; i++) {
            uint256 pid = parents[i];
            require(pid > 0 && pid <= batchCount, "Batch not found");
            Batch storage p = batches[pid];
            require(p.status == Status.InSilo, "Parent not in silo");
            require(!p.consumed, "Parent already consumed");
            require(p.holder == msg.sender, "Parent held by another operator");
            for (uint256 j = 0; j < i; j++) require(parents[j] != pid, "Duplicate parent");
            total += p.weightKg;
            moistureWeighted += p.weightKg * p.moistureBP;
        }

        uint256 avg = moistureWeighted / total;
        Batch storage c;
        (childId, c) = _newBatch();
        c.origin = "Blended in silo";
        c.variety = "Mixed";
        c.weightKg = total;
        c.moistureBP = avg;
        c.grade = avg <= GRADE_A_MAX ? Grade.A : Grade.B;
        c.status = Status.InSilo;
        c.holder = msg.sender;
        c.isComposite = true;

        uint256 used;
        for (uint256 i = 0; i < n; i++) {
            Batch storage p = batches[parents[i]];
            uint256 share = (i == n - 1) ? BASIS - used : (p.weightKg * BASIS) / total;
            used += share;
            parentIds[childId].push(parents[i]);
            parentShareBP[childId].push(share);
            p.consumed = true;
        }
        _log(childId, Status.InSilo, "Blended from multiple batches");
        emit BatchBlended(childId, parents, parentShareBP[childId], total);
    }

    // ======================= 6. MILL (Miller) =======================
    function receiveAtMill(uint256 id) external onlyRole(Role.Miller) exists(id) {
        Batch storage b = batches[id];
        require(b.status == Status.InSilo, "Batch not in silo");
        require(!b.consumed, "Batch already consumed");
        b.status = Status.AtMill;
        b.holder = msg.sender;
        _log(id, Status.AtMill, "Received at mill");
    }

    function mill(uint256 id, uint256 flourKg) external onlyRole(Role.Miller) exists(id) returns (uint256 flourId) {
        Batch storage b = batches[id];
        require(b.status == Status.AtMill, "Batch not at mill");
        require(!b.consumed, "Batch already consumed");
        require(b.holder == msg.sender, "Batch held by another miller");
        require(flourKg > 0 && flourKg <= b.weightKg, "Flour mass exceeds grain mass");

        b.consumed = true;
        Batch storage f;
        (flourId, f) = _newBatch();
        f.origin = "Milled flour";
        f.variety = b.variety;
        f.weightKg = flourKg;
        f.moistureBP = b.moistureBP;
        f.grade = b.grade;
        f.status = Status.Milled;
        f.holder = msg.sender;
        f.isFlour = true;
        parentIds[flourId].push(id);
        parentShareBP[flourId].push(BASIS);
        _log(flourId, Status.Milled, "Flour produced");
        emit Milled(flourId, id, flourKg);
    }

    // ======================= 7. DISTRIBUTION =======================
    function dispatchFlour(uint256 id, address distributor) external onlyRole(Role.Miller) exists(id) {
        Batch storage b = batches[id];
        require(b.isFlour && b.status == Status.Milled, "Flour not ready to dispatch");
        require(b.holder == msg.sender, "Flour held by another miller");
        require(_roleOf(distributor) == Role.Distributor, "Target is not an active distributor");
        b.status = Status.AtDistributor;
        b.holder = distributor;
        _log(id, Status.AtDistributor, "Dispatched to distributor");
    }

    function dispatchToRetailer(uint256 id, address retailer) external onlyRole(Role.Distributor) exists(id) {
        Batch storage b = batches[id];
        require(b.status == Status.AtDistributor, "Flour not at distributor");
        require(b.holder == msg.sender, "Flour held by another distributor");
        require(_roleOf(retailer) == Role.Retailer, "Target is not an active retailer");
        b.status = Status.AtRetailer;
        b.holder = retailer;
        _log(id, Status.AtRetailer, "Delivered to retailer");
    }

    // ======================= 8. DOCUMENTS (files live on IPFS, only the CID is stored here) =======================
    function attachDocument(uint256 id, string calldata cid, string calldata kind, string calldata name)
        external exists(id)
    {
        Role r = _roleOf(msg.sender);
        require(r != Role.None, "Role not allowed for this action");
        Batch storage b = batches[id];
        require(
            r == Role.Admin || r == Role.Inspector || r == Role.Gateway ||
            b.holder == msg.sender || b.farmer == msg.sender,
            "Not allowed to attach a document to this batch"
        );
        require(bytes(cid).length > 0 && bytes(cid).length <= 100, "Invalid CID");
        docs[id].push(Document(cid, kind, name, msg.sender, block.timestamp));
        emit DocumentAttached(id, cid, kind, name, msg.sender);
    }

    // ======================= READ-ONLY (anyone, incl. consumers) =======================
    function getBatch(uint256 id) external view exists(id) returns (Batch memory) { return batches[id]; }

    function getProvenance(uint256 id) external view exists(id)
        returns (uint256[] memory parents, uint256[] memory sharesBP)
    { return (parentIds[id], parentShareBP[id]); }

    function getDocuments(uint256 id) external view exists(id) returns (Document[] memory) { return docs[id]; }

    function getHistory(uint256 id) external view exists(id) returns (Movement[] memory) { return history[id]; }
}
