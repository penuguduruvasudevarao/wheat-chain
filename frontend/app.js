// WheatChain frontend: MetaMask wallet + role-based screens on top of the smart contract (ethers.js v6)
(() => {
  const cfg = window.WHEAT_CONFIG;
  const $ = (s) => document.querySelector(s);

  const ROLE = ["None", "Admin", "Farmer", "Quality Inspector", "IoT Gateway", "Transporter", "Silo Operator", "Miller", "Distributor", "Retailer"];
  const ICON = ["", "🛡️", "👨‍🌾", "🔬", "📡", "🚚", "🏭", "⚙️", "🏬", "🛒"];
  const STATUS = ["Created", "Inspected", "Rejected", "In Transit", "In Silo", "At Mill", "Milled", "At Distributor", "At Retailer"];
  const GRADE = ["–", "A", "B"];
  const GRADE_CLS = ["", "gA", "gB"];
  const VARIETIES = ["Lokwan", "Sharbati", "HD-2189", "PBW-343", "Other"];
  const PERMS = {
    1: "Register users and give them a role · activate / deactivate users · create batches on behalf of farmers",
    2: "Create own wheat batches (harvest declaration)",
    3: "Inspect batches: verify weight and test moisture (grades A / B or rejects)",
    4: "Same as Inspector, but done automatically by the sensor device (next semester)",
    5: "Pick up inspected batches and carry them to the silo",
    6: "Receive batches at the silo · blend batches (mass-balance)",
    7: "Receive grain at the mill · mill grain into flour · dispatch flour to a distributor",
    8: "Receive flour · dispatch flour to a retailer",
    9: "Receive flour for sale (consumers scan the QR code)",
  };
  const ZERO = "0x0000000000000000000000000000000000000000";

  let rpc, reader, walletProvider = null, account = null;
  let users = [], batches = [], me = null, myRole = 0, busy = false, auditRows = [];

  // ---------- helpers ----------
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const pct = (bp) => (Number(bp) / 100).toFixed(2) + " %";
  const short = (h) => h.slice(0, 8) + "…" + h.slice(-6);
  const fmtTime = (ts) => new Date(Number(ts) * 1000).toLocaleString();
  const gradeOf = (bp) => (bp <= 1200 ? 1 : bp <= 1400 ? 2 : 0);
  const lc = (a) => (a || "").toLowerCase();
  const userOf = (a) => users.find((u) => lc(u.wallet) === lc(a));
  const nameOf = (a) => (!a || a === ZERO ? "—" : userOf(a) ? userOf(a).name : short(a));
  const byId = (id) => batches.find((b) => b.id === Number(id));
  const typeOf = (b) => (b.flour ? "Flour" : b.comp ? "Blend" : "Grain");
  const typeCls = (b) => (b.flour ? "t-flour" : b.comp ? "t-comp" : "t-grain");
  const roleBadge = (u) => `<span class="role-badge r${u.role} ${u.active ? "" : "off"}">${ICON[u.role]} ${ROLE[u.role]}</span>`;
  const statusBadge = (s) => `<span class="badge ${s === 2 ? "bad" : "s-" + (s === 1 || s === 3 || s === 4 ? 1 : s === 0 ? 0 : 2)}">${STATUS[s]}</span>`;

  function toast(msg, type = "info") {
    const d = document.createElement("div");
    d.className = "toast " + type;
    d.textContent = msg;
    $("#toasts").appendChild(d);
    setTimeout(() => d.remove(), type === "err" ? 8000 : 4000);
  }

  function reasonOf(e) {
    if (e && (e.code === "ACTION_REJECTED" || e.code === 4001)) return "You rejected the request in MetaMask.";
    const text = [e.reason, e.revert && e.revert.args && e.revert.args[0], e.info && e.info.error && e.info.error.message,
      e.error && e.error.message, e.shortMessage, e.message].filter(Boolean).join(" | ");
    let m = text.match(/reverted with reason string '([^']+)'/) || text.match(/reason="([^"]+)"/) || text.match(/revert ([A-Za-z0-9 :.,%>\-]+)/);
    if (m) return m[1].trim();
    return (e.shortMessage || e.message || "Transaction failed").slice(0, 180);
  }

  function setBusy(v) { document.querySelectorAll(".btn").forEach((b) => (b.disabled = v)); }

  // ---------- wallet ----------
  async function ensureNetwork() {
    const eth = window.ethereum;
    const cid = await eth.request({ method: "eth_chainId" });
    if (cid.toLowerCase() === cfg.chainIdHex) return;
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: cfg.chainIdHex }] });
    } catch (e) {
      if (e.code === 4902 || /unrecognized|not added|add/i.test(e.message || "")) {
        await eth.request({ method: "wallet_addEthereumChain", params: [{
          chainId: cfg.chainIdHex, chainName: cfg.chainName, rpcUrls: [cfg.rpc],
          nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } }] });
      } else throw e;
    }
  }

  async function connectWallet(userClicked) {
    if (!window.ethereum) {
      if (userClicked) toast("MetaMask not found. Install the MetaMask extension in Chrome, then reload this page.", "err");
      return;
    }
    try {
      const accs = await window.ethereum.request({ method: userClicked ? "eth_requestAccounts" : "eth_accounts" });
      if (!accs || !accs.length) return;
      await ensureNetwork();
      account = accs[0];
      walletProvider = new ethers.BrowserProvider(window.ethereum);
    } catch (e) {
      toast("Wallet: " + reasonOf(e), "err");
    }
    await refresh();
  }

  // run a transaction: simulate first (clear error text), then MetaMask pop-up, then wait for block
  async function send(label, method, args) {
    if (busy) return null;
    if (!walletProvider || !account) { toast("Connect MetaMask first (button at top right).", "err"); return null; }
    busy = true; setBusy(true);
    let result = null;
    try {
      try { await reader[method].staticCall(...args, { from: account }); }
      catch (e) { const r = reasonOf(e); toast(`${label} ✘  ${r}`, "err"); result = { error: r }; return result; }
      await ensureNetwork();
      toast("Confirm in MetaMask: " + label, "info");
      const signer = await walletProvider.getSigner();
      const tx = await reader.connect(signer)[method](...args);
      toast("Waiting for the block…", "info");
      result = await tx.wait();
      toast(`${label} ✔  (gas used: ${result.gasUsed})`, "ok");
      return result;
    } catch (e) {
      const r = reasonOf(e);
      toast(`${label} ✘  ${r}`, "err");
      return { error: r };
    } finally {
      busy = false; setBusy(false);
      await refresh();
    }
  }

  // ---------- load ----------
  async function loadAll() {
    const ul = await reader.getUsers();
    users = ul.map((u) => ({ wallet: u.wallet, name: u.name, org: u.organisation, loc: u.location, role: Number(u.role), active: u.active, ts: Number(u.createdAt) }));
    const n = Number(await reader.batchCount());
    const ids = Array.from({ length: n }, (_, i) => i + 1);
    const list = await Promise.all(ids.map((i) => reader.getBatch(i)));
    const prov = await Promise.all(ids.map((i) => reader.getProvenance(i)));
    batches = list.map((b, i) => ({
      id: Number(b.id), farmer: b.farmer, origin: b.origin, variety: b.variety, kg: Number(b.weightKg), moist: Number(b.moistureBP),
      grade: Number(b.grade), status: Number(b.status), holder: b.holder, comp: b.isComposite, flour: b.isFlour,
      consumed: b.consumed, ts: Number(b.createdAt), parents: prov[i][0].map(Number), shares: prov[i][1].map(Number),
    }));
    me = account ? userOf(account) : null;
    myRole = me && me.active ? me.role : 0;
  }

  async function refresh() {
    try {
      const code = await rpc.getCode(cfg.address);
      if (code === "0x") {
        showBanner("The contract was not found on this blockchain. Stop the program, run  npm run reset  then  npm start  again, and reload.");
        setStatus(false, "Contract missing");
        return;
      }
      showBanner(null);
      await loadAll();
      const blk = await rpc.getBlockNumber();
      setStatus(true, `Ganache · block ${blk} · ${short(cfg.address)}`);
      renderMe(); renderTabs(); renderDashboard(); await renderUsers(); renderWork(); renderQuick();
      if ($("#tab-audit").classList.contains("active")) renderAudit();
    } catch (e) {
      console.error(e);
      setStatus(false, "Cannot reach Ganache");
      showBanner(`Cannot reach the blockchain at ${cfg.rpc}. Run  npm start  and keep that window open.`);
    }
  }

  function showBanner(t) { const b = $("#banner"); b.hidden = !t; if (t) b.textContent = t; }
  function setStatus(ok, t) { $("#status").className = "pill " + (ok ? "ok" : "bad"); $("#statusText").textContent = t; }

  function renderMe() {
    const box = $("#meBox");
    if (!account) { box.innerHTML = "Guest (read-only)"; $("#btnConnect").hidden = false; }
    else {
      $("#btnConnect").hidden = true;
      box.innerHTML = me ? `<b>${esc(me.name)}</b>${roleBadge(me)}` : `<b>${short(account)}</b>not registered`;
    }
    $("#roleHint").textContent = !account
      ? "You are a guest: you can view everything and trace batches. Connect MetaMask to act."
      : me ? `You are ${me.name} (${ROLE[me.role]}${me.active ? "" : ", DEACTIVATED"}). Allowed: ${PERMS[me.role]}.`
           : "This wallet is not registered. Ask the Admin to register it.";
  }

  function renderTabs() {
    $("#tabUsers").hidden = myRole !== 1;
    if (myRole !== 1 && $("#tab-users").classList.contains("active")) switchTab("dashboard");
  }

  // ---------- dashboard ----------
  function renderDashboard() {
    const grainOk = batches.filter((b) => !b.comp && !b.flour && b.status !== 0 && b.status !== 2);
    const kg = (a) => a.reduce((s, b) => s + b.kg, 0).toLocaleString("en-IN") + " kg";
    const rej = batches.filter((b) => b.status === 2).length;
    const stats = [
      ["Total batches", batches.length], ["Active users", users.filter((u) => u.active).length],
      ["Grain accepted", kg(grainOk)], ["Flour produced", kg(batches.filter((b) => b.flour))],
      ["Rejected (too wet)", rej, rej ? "warn" : ""],
    ];
    $("#stats").innerHTML = stats.map(([l, n, c]) => `<div class="stat ${c || ""}"><div class="n">${n}</div><div class="l">${l}</div></div>`).join("");

    $("#pipeline").innerHTML = STATUS.map((s, i) => {
      const n = batches.filter((b) => b.status === i && !b.consumed).length;
      return `<div class="stage ${i === 2 ? "rej" : ""}"><div class="n">${n}</div><div class="l">${s}</div></div>`;
    }).join("");

    $("#batchTable tbody").innerHTML = batches.length
      ? [...batches].reverse().map((b) => {
          const h = userOf(b.holder);
          return `<tr class="${b.consumed ? "consumed" : ""}">
            <td><b>#${b.id}</b></td><td><span class="badge ${typeCls(b)}">${typeOf(b)}</span></td>
            <td>${esc(nameOf(b.farmer))}<div class="sub">${esc(b.origin)}</div></td>
            <td>${b.kg.toLocaleString("en-IN")}</td><td>${b.status === 0 ? "—" : pct(b.moist)}</td>
            <td>${b.grade ? `<span class="badge ${GRADE_CLS[b.grade]}">Grade ${GRADE[b.grade]}</span>` : "–"}</td>
            <td>${statusBadge(b.status)}${b.consumed ? '<div class="sub">used up</div>' : ""}</td>
            <td>${esc(nameOf(b.holder))}${h ? `<div class="sub">${ROLE[h.role]}</div>` : ""}</td></tr>`;
        }).join("")
      : `<tr><td colspan="8" class="empty">No batches yet. A farmer (or the admin) creates the first one in “My Work”.</td></tr>`;

    const checks = [];
    batches.filter((b) => b.comp).forEach((c) => {
      const sum = c.parents.reduce((a, p) => a + byId(p).kg, 0);
      const bp = c.shares.reduce((a, s) => a + s, 0);
      checks.push([sum === c.kg, `Blend #${c.id}: parents weigh ${sum} kg = blend ${c.kg} kg (mass conserved)`]);
      checks.push([bp === 10000, `Blend #${c.id}: provenance shares add up to ${bp} bp (must be 10,000)`]);
    });
    batches.filter((b) => b.flour).forEach((f) => { const g = byId(f.parents[0]); checks.push([f.kg <= g.kg, `Flour #${f.id} (${f.kg} kg) ≤ grain #${g.id} (${g.kg} kg)`]); });
    if (batches.length) {
      const used = {}; let dup = false;
      batches.forEach((c) => c.parents.forEach((p) => { if (used[p]) dup = true; used[p] = 1; }));
      checks.push([!dup, "No parent batch is used by more than one child (no double counting)"]);
      checks.push([!batches.some((b) => !b.comp && !b.flour && b.status > 2 && b.moist > 1400), "Every batch that moved past inspection has moisture ≤ 14 %"]);
      checks.push([batches.every((b) => b.status !== 2 || !b.consumed), "No rejected batch was ever used downstream"]);
    }
    $("#checks").innerHTML = checks.length ? checks.map(([ok, t]) => `<li>${ok ? "✅" : "❌"} ${esc(t)}</li>`).join("") : `<li class="hint">Checks appear when there is data.</li>`;
  }

  // ---------- users (admin) ----------
  async function renderUsers() {
    const keep = $("#uRole").value;
    $("#uRole").innerHTML = ROLE.map((r, i) => (i ? `<option value="${i}">${ICON[i]} ${r}</option>` : "")).join("");
    $("#uRole").value = keep || 2;
    $("#permTable").innerHTML = `<thead><tr><th>Role</th><th>Allowed actions on the blockchain</th></tr></thead><tbody>` +
      ROLE.map((r, i) => (i ? `<tr><td><span class="role-badge r${i}">${ICON[i]} ${r}</span></td><td>${PERMS[i]}</td></tr>` : "")).join("") + "</tbody>";
    $("#userTable tbody").innerHTML = users.map((u) => `<tr class="${u.active ? "" : "consumed"}">
        <td><b>${esc(u.name)}</b></td><td>${roleBadge(u)}</td><td>${esc(u.org)}</td><td>${esc(u.loc)}</td>
        <td class="mono">${short(u.wallet)}</td><td>${u.active ? "Active" : "Deactivated"}</td>
        <td>${lc(u.wallet) === lc(account) ? "" : `<button class="btn sm ${u.active ? "danger" : ""}" data-uact="${u.active ? "off" : "on"}" data-addr="${u.wallet}">${u.active ? "Deactivate" : "Activate"}</button>`}</td></tr>`).join("");
    if (myRole === 1) {
      try {
        const accs = await rpc.send("eth_accounts", []);
        const free = accs.map((a, i) => [a, i]).filter(([a]) => !userOf(a));
        const cur = $("#uPick").value;
        $("#uPick").innerHTML = `<option value="">— choose —</option>` + free.map(([a, i]) => `<option value="${a}">Account ${i} · ${short(a)}</option>`).join("");
        $("#uPick").value = cur;
      } catch (e) {}
    }
  }

  // ---------- my work (role based) ----------
  const table = (heads, rows, empty) => rows.length
    ? `<div class="table-wrap"><table><thead><tr>${heads.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`
    : `<p class="hint">${empty}</p>`;
  const card = (title, desc, body) => `<div class="panel"><h2>${title}</h2>${desc ? `<p class="hint">${desc}</p>` : ""}${body}</div>`;
  const kgOf = (b) => b.kg.toLocaleString("en-IN");
  const mine = (b) => lc(b.holder) === lc(account);
  const gradeBadge = (b) => `<span class="badge ${GRADE_CLS[b.grade]}">Grade ${GRADE[b.grade]}</span>`;

  function createCard() {
    const farmers = users.filter((u) => u.role === 2 && u.active);
    const list = myRole === 1 ? farmers : farmers.filter((u) => lc(u.wallet) === lc(account));
    const opts = list.map((u) => `<option value="${u.wallet}" data-loc="${esc(u.loc)}">${esc(u.name)} · ${esc(u.loc)}</option>`).join("");
    const first = list[0];
    return card("Create a new wheat batch", myRole === 1 ? "As Admin you create the batch on behalf of a registered farmer." : "Declare the wheat you harvested. The inspector will verify the weight and test the moisture.",
      `<div class="form-grid">
        <label>Farmer <select id="cbFarmer">${opts || "<option value=''>No active farmer</option>"}</select></label>
        <label>Field / village <input id="cbOrigin" value="${esc(first ? first.loc : "")}"></label>
        <label>Variety <select id="cbVariety">${VARIETIES.map((v) => `<option>${v}</option>`).join("")}</select></label>
        <label>Declared weight (kg) <input type="number" id="cbKg" min="1" value="5000"></label>
      </div><button class="btn primary" data-act="create">Create batch on blockchain</button>`);
  }

  function renderWork() {
    const w = $("#work");
    if (!account) { w.innerHTML = `<div class="notice">🦊 Connect MetaMask (top right) to do work. Consumers do not need a wallet: use the <b>Trace &amp; QR</b> tab.</div>`; return; }
    if (!me) { w.innerHTML = `<div class="notice err">This wallet <span class="mono">${esc(account)}</span> is not registered. Ask the Admin to register it in the Users tab.</div>`; return; }
    if (!me.active) { w.innerHTML = `<div class="notice err">Your account was deactivated by the Admin. You can view data but not make changes.</div>`; return; }

    const ticked = new Set([...document.querySelectorAll(".blend-cb:checked")].map((i) => i.value));
    let h = `<div class="notice">${ICON[me.role]} Working as <b>${esc(me.name)}</b> · ${ROLE[me.role]}</div>`;
    const open = (b) => !b.consumed;

    if (myRole === 1) h += createCard() + card("Users", "", `<p class="hint">Register and manage users in the <b>Users (Admin)</b> tab.</p>`);

    if (myRole === 2) {
      h += createCard();
      h += card("My batches", "", table(["ID", "Variety", "Declared / verified kg", "Moisture", "Status"],
        batches.filter((b) => lc(b.farmer) === lc(account) && !b.comp && !b.flour).reverse().map((b) =>
          `<tr><td><b>#${b.id}</b></td><td>${esc(b.variety)}</td><td>${kgOf(b)}</td><td>${b.status === 0 ? "—" : pct(b.moist)}</td><td>${statusBadge(b.status)}</td></tr>`), "You have not created any batch yet."));
    }

    if (myRole === 3 || myRole === 4) {
      const rows = batches.filter((b) => b.status === 0).map((b) => `<tr data-id="${b.id}"><td><b>#${b.id}</b></td>
        <td>${esc(nameOf(b.farmer))}<div class="sub">${esc(b.origin)} · ${esc(b.variety)}</div></td><td>${kgOf(b)}</td>
        <td class="act"><input class="inline-in in-kg" type="number" min="1" value="${b.kg}" title="verified weight kg">
          <input class="inline-in in-m" type="number" step="0.01" min="0" placeholder="moisture %"><span class="pv"></span>
          <button class="btn sm ghost" data-act="sim" data-id="${b.id}">🎲 ${myRole === 4 ? "Read sensor" : "Sample"}</button>
          <button class="btn sm primary" data-act="inspect" data-id="${b.id}">Submit</button></td></tr>`);
      h += card("Batches waiting for " + (myRole === 4 ? "sensor reading" : "inspection"),
        "Enter the verified weight and the moisture. Moisture above 14 % is rejected and recorded on the blockchain; up to 12 % is Grade A, up to 14 % Grade B.",
        table(["ID", "Farmer / origin", "Declared kg", "Verified weight · moisture"], rows, "Nothing waiting for inspection."));
    }

    if (myRole === 5) {
      h += card("Inspected batches ready for pickup", "Enter your vehicle number and pick the batch up.",
        table(["ID", "Farmer / origin", "kg", "Grade", ""], batches.filter((b) => b.status === 1).map((b) => `<tr data-id="${b.id}"><td><b>#${b.id}</b></td>
          <td>${esc(nameOf(b.farmer))}<div class="sub">${esc(b.origin)}</div></td><td>${kgOf(b)}</td><td>${gradeBadge(b)}</td>
          <td class="act"><input class="inline-in wide in-veh" placeholder="MH-12-AB-1234"><button class="btn sm primary" data-act="pickup" data-id="${b.id}">Pick up</button></td></tr>`), "No inspected batch is waiting."));
      h += card("My loads in transit", "", table(["ID", "From", "kg"], batches.filter((b) => b.status === 3 && mine(b)).map((b) =>
        `<tr><td><b>#${b.id}</b></td><td>${esc(nameOf(b.farmer))}</td><td>${kgOf(b)}</td></tr>`), "Nothing on your truck."));
    }

    if (myRole === 6) {
      h += card("Incoming deliveries", "Batches on a truck, waiting to be received at the silo.",
        table(["ID", "From", "kg", "Moisture", "Carrier", ""], batches.filter((b) => b.status === 3).map((b) => `<tr><td><b>#${b.id}</b></td>
          <td>${esc(nameOf(b.farmer))}</td><td>${kgOf(b)}</td><td>${pct(b.moist)}</td><td>${esc(nameOf(b.holder))}</td>
          <td><button class="btn sm primary" data-act="silo" data-id="${b.id}">Receive at silo</button></td></tr>`), "No truck is arriving."));
      const inSilo = batches.filter((b) => b.status === 4 && open(b) && mine(b));
      h += card("Blend batches in my silo", "Tick two or more batches. The contract records each parent's share automatically.",
        (inSilo.length ? `<div class="blend-list">${inSilo.map((b) => `<label class="blend-item"><input type="checkbox" class="blend-cb" value="${b.id}" ${ticked.has(String(b.id)) ? "checked" : ""}>
          #${b.id} · ${kgOf(b)} kg · ${pct(b.moist)}${b.comp ? " · blend" : ""}</label>`).join("")}</div>
          <div id="blendPreview" class="preview"></div><button class="btn primary" data-act="blend">Blend selected batches</button>`
          : `<p class="hint">No batches in your silo yet.</p>`));
    }

    if (myRole === 7) {
      h += card("Grain in silos (ready for the mill)", "", table(["ID", "Type", "kg", "Moisture", "Grade", "Silo", ""], batches.filter((b) => b.status === 4 && open(b)).map((b) =>
        `<tr><td><b>#${b.id}</b></td><td><span class="badge ${typeCls(b)}">${typeOf(b)}</span></td><td>${kgOf(b)}</td><td>${pct(b.moist)}</td>
        <td>${gradeBadge(b)}</td><td>${esc(nameOf(b.holder))}</td>
        <td><button class="btn sm primary" data-act="rcvmill" data-id="${b.id}">Receive at mill</button></td></tr>`), "No grain waiting in silos."));
      h += card("Grain at my mill", "Flour weight can never be more than the grain weight.", table(["ID", "kg grain", ""], batches.filter((b) => b.status === 5 && open(b) && mine(b)).map((b) =>
        `<tr data-id="${b.id}"><td><b>#${b.id}</b></td><td>${kgOf(b)}</td><td class="act"><input class="inline-in in-flour" type="number" min="1" max="${b.kg}" value="${Math.round(b.kg * 0.72)}">
        <span class="sub">kg flour</span> <button class="btn sm primary" data-act="mill" data-id="${b.id}">Mill into flour</button></td></tr>`), "No grain at your mill."));
      const dists = users.filter((u) => u.role === 8 && u.active);
      h += card("My flour (ready to dispatch)", "", table(["ID", "kg", "Grade", ""], batches.filter((b) => b.flour && b.status === 6 && mine(b)).map((b) =>
        `<tr data-id="${b.id}"><td><b>#${b.id}</b></td><td>${kgOf(b)}</td><td>${gradeBadge(b)}</td>
        <td class="act"><select class="inline-in wide in-to">${dists.map((u) => `<option value="${u.wallet}">${esc(u.name)}</option>`).join("")}</select>
        <button class="btn sm primary" data-act="toDist" data-id="${b.id}">Dispatch to distributor</button></td></tr>`), "No flour waiting."));
    }

    if (myRole === 8) {
      const rets = users.filter((u) => u.role === 9 && u.active);
      h += card("Flour at my warehouse", "", table(["ID", "kg", "Grade", ""], batches.filter((b) => b.status === 7 && mine(b)).map((b) =>
        `<tr data-id="${b.id}"><td><b>#${b.id}</b></td><td>${kgOf(b)}</td><td>${gradeBadge(b)}</td>
        <td class="act"><select class="inline-in wide in-to">${rets.map((u) => `<option value="${u.wallet}">${esc(u.name)}</option>`).join("")}</select>
        <button class="btn sm primary" data-act="toRet" data-id="${b.id}">Dispatch to retailer</button></td></tr>`), "No flour at your warehouse."));
    }

    if (myRole === 9) {
      h += card("Flour in my store", "Customers can scan the QR code of each batch to see its full journey.", table(["ID", "kg", "Grade", ""], batches.filter((b) => b.status === 8 && mine(b)).map((b) =>
        `<tr><td><b>#${b.id}</b></td><td>${kgOf(b)}</td><td>${gradeBadge(b)}</td>
        <td><button class="btn sm" data-act="trace" data-id="${b.id}">Show QR / journey</button></td></tr>`), "No flour in your store yet."));
    }
    w.innerHTML = h;
    updateBlendPreview();
  }

  function updateBlendPreview() {
    const box = $("#blendPreview");
    if (!box) return;
    const ids = [...document.querySelectorAll(".blend-cb:checked")].map((i) => Number(i.value));
    if (!ids.length) { box.innerHTML = ""; return; }
    const sel = ids.map(byId);
    const total = sel.reduce((a, b) => a + b.kg, 0);
    const mw = Math.floor(sel.reduce((a, b) => a + b.kg * b.moist, 0) / total);
    box.innerHTML = `<b>Preview:</b> total ${total} kg · average moisture ${pct(mw)} · Grade ${GRADE[gradeOf(mw)]}<br>` +
      sel.map((b) => `Batch #${b.id}: ${b.kg} kg → ${((b.kg / total) * 100).toFixed(2)} %`).join("<br>");
  }

  function handleWorkClick(e) {
    const btn = e.target.closest("[data-act]");
    if (!btn) return;
    const act = btn.dataset.act, id = Number(btn.dataset.id);
    const tr = btn.closest("tr");
    const q = (s) => (tr ? tr.querySelector(s) : null);
    switch (act) {
      case "create": {
        const farmer = $("#cbFarmer").value, kg = Number($("#cbKg").value);
        if (!farmer) return toast("No active farmer available.", "err");
        return send(`Create batch (${kg} kg)`, "createBatch", [farmer, $("#cbOrigin").value || "Farm", $("#cbVariety").value, kg]);
      }
      case "sim": {
        const b = byId(id);
        let m = 10 + Math.random() * 3.8;
        if (Math.random() < 0.2) m = 14.2 + Math.random() * 1.6;
        q(".in-kg").value = Math.round(b.kg * (0.98 + Math.random() * 0.03));
        q(".in-m").value = m.toFixed(2);
        return q(".in-m").dispatchEvent(new Event("input", { bubbles: true }));
      }
      case "inspect": {
        const kg = Number(q(".in-kg").value), m = q(".in-m").value;
        if (m === "" || !(kg > 0)) return toast("Enter weight and moisture first.", "err");
        return send(`Inspect #${id}`, "inspectBatch", [id, kg, Math.round(Number(m) * 100)]);
      }
      case "pickup": {
        const v = q(".in-veh").value.trim();
        if (!v) return toast("Enter the vehicle number.", "err");
        return send(`Pick up #${id}`, "pickUp", [id, v]);
      }
      case "silo": return send(`Receive #${id} at silo`, "receiveAtSilo", [id]);
      case "blend": {
        const ids = [...document.querySelectorAll(".blend-cb:checked")].map((i) => Number(i.value));
        return send(`Blend [${ids.join(", ")}]`, "blend", [ids]);
      }
      case "rcvmill": return send(`Receive #${id} at mill`, "receiveAtMill", [id]);
      case "mill": return send(`Mill #${id}`, "mill", [id, Number(q(".in-flour").value)]);
      case "toDist": return send(`Dispatch flour #${id}`, "dispatchFlour", [id, q(".in-to").value]);
      case "toRet": return send(`Deliver flour #${id}`, "dispatchToRetailer", [id, q(".in-to").value]);
      case "trace": switchTab("trace"); $("#traceId").value = id; return showTrace(id);
    }
  }

  // ---------- trace ----------
  function renderQuick() {
    const el = $("#traceQuick"), old = el.value;
    el.innerHTML = `<option value="">Quick pick…</option>` + [...batches].reverse().map((b) => `<option value="${b.id}">#${b.id} ${typeOf(b)} · ${b.kg} kg · ${STATUS[b.status]}</option>`).join("");
    el.value = old;
  }

  function effectiveSources(id, f = 1, out = {}) {
    const b = byId(id);
    if (!b.parents.length) { out[id] = (out[id] || 0) + f; return out; }
    b.parents.forEach((p, i) => effectiveSources(p, f * (b.shares[i] / 10000), out));
    return out;
  }

  function nodeHtml(id, shareBp) {
    const b = byId(id);
    const kids = b.parents.map((p, i) => nodeHtml(p, b.shares[i])).join("");
    return `<li>${shareBp != null ? `<span class="share-tag">contributes ${(shareBp / 100).toFixed(2)} % to its child</span>` : ""}<div class="node">
      <div class="hd"><span>#${b.id}</span><span class="badge ${typeCls(b)}">${typeOf(b)}</span>
      ${b.grade ? gradeBadge(b) : ""}${statusBadge(b.status)}</div>
      <div class="meta">${b.kg.toLocaleString("en-IN")} kg${b.status ? " · moisture " + pct(b.moist) : ""}${b.farmer !== ZERO ? " · " + esc(nameOf(b.farmer)) + ", " + esc(b.origin) : ""}</div>
      ${shareBp != null ? `<div class="bar" style="margin-top:6px"><i style="width:${shareBp / 100}%"></i></div>` : ""}</div>${kids ? `<ul>${kids}</ul>` : ""}</li>`;
  }

  async function journey(id, acc = []) {
    const b = byId(id);
    for (const p of b.parents) await journey(p, acc);
    const h = await reader.getHistory(id);
    h.forEach((m) => acc.push({ batch: id, actor: m.actor, status: Number(m.status), time: Number(m.time), note: m.note }));
    return acc;
  }

  async function showTrace(id) {
    id = Number(id);
    const out = $("#traceResult");
    if (!id || !byId(id)) { out.innerHTML = `<div class="panel"><p class="hint">Batch #${esc(id || "?")} not found on the blockchain.</p></div>`; return; }
    const src = effectiveSources(id);
    const srcRows = Object.entries(src).sort((a, b) => b[1] - a[1]).map(([sid, f]) => {
      const s = byId(sid);
      return `<tr><td><b>#${s.id}</b></td><td>${esc(nameOf(s.farmer))}</td><td>${esc(s.origin)} · ${esc(s.variety)}</td><td>${s.kg.toLocaleString("en-IN")} kg</td><td>${s.status ? pct(s.moist) : "—"}</td>
        <td>${s.grade ? gradeBadge(s) : "–"}</td><td style="min-width:120px"><div class="bar"><i style="width:${f * 100}%"></i></div></td><td><b>${(f * 100).toFixed(2)} %</b></td></tr>`;
    }).join("");
    const url = location.origin + location.pathname + "#trace=" + id;
    let qr = "";
    try { const q = qrcode(0, "M"); q.addData(url); q.make(); qr = q.createSvgTag({ scalable: true, cellSize: 4, margin: 2 }); } catch (e) { qr = "QR unavailable"; }
    const steps = (await journey(id)).map((s, i) => ({ ...s, i })).sort((a, b) => a.time - b.time || a.i - b.i);
    const tl = steps.map((m) => `<li><b>${STATUS[m.status]}</b> · batch #${m.batch}<br>${esc(m.note)}<br>
      <span class="when">${esc(nameOf(m.actor))}${userOf(m.actor) ? " (" + ROLE[userOf(m.actor).role] + ")" : ""} · ${fmtTime(m.time)}</span></li>`).join("");
    const docsHtml = await documentsPanel(id);
    out.innerHTML = `<div class="trace-grid"><div>
        <div class="panel"><h2>Family tree of batch #${id}</h2><div class="tree"><ul>${nodeHtml(id, null)}</ul></div></div>
        <div class="panel"><h2>Original farms behind this batch</h2><div class="table-wrap"><table><thead><tr><th>Batch</th><th>Farmer</th><th>Origin</th><th>Weight</th><th>Moisture</th><th>Grade</th><th></th><th>Final share</th></tr></thead><tbody>${srcRows}</tbody></table></div>
          <p class="hint">Final share = product of all shares along the path (mass-balance provenance).</p></div>
        ${docsHtml}
        <div class="panel"><h2>Complete journey (who did what, when)</h2><ul class="timeline">${tl}</ul></div>
      </div>
      <div class="panel qr-box"><h2>Consumer QR</h2>${qr}<p class="hint">Scan to open the journey of batch #${id}.</p><div class="url">${esc(url)}</div></div></div>`;
  }

  // ---------- documents (IPFS + on-chain CID) ----------
  const api = async (p, opt) => {
    const r = await fetch(p, opt);
    let j = {}; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error(j.error || r.statusText);
    return j;
  };

  function lineage(id, set = new Set()) { set.add(id); byId(id).parents.forEach((p) => lineage(p, set)); return set; }

  function canAttach(b) {
    if (!me || !me.active) return false;
    return [1, 3, 4].includes(me.role) || lc(b.holder) === lc(account) || lc(b.farmer) === lc(account);
  }

  async function documentsPanel(id) {
    const ids = [...lineage(id)].sort((a, b) => a - b);
    const lists = await Promise.all(ids.map((i) => reader.getDocuments(i)));
    const rows = [];
    ids.forEach((bid, k) => lists[k].forEach((d) => rows.push({ bid, cid: d.cid, kind: d.kind, name: d.name, by: d.uploader, time: Number(d.time) })));
    const table = rows.length
      ? `<div class="table-wrap docs"><table><thead><tr><th>Batch</th><th>Type</th><th>File (opens from IPFS)</th><th>IPFS CID (fingerprint on blockchain)</th><th>Uploaded by</th></tr></thead><tbody>` +
        rows.map((r) => `<tr><td>#${r.bid}</td><td>${esc(r.kind)}</td><td><a href="/ipfs/${esc(r.cid)}" target="_blank" rel="noopener">${esc(r.name)}</a></td>
          <td class="mono" title="${esc(r.cid)}">${esc(r.cid.slice(0, 14))}…${esc(r.cid.slice(-6))}</td><td>${esc(nameOf(r.by))}<div class="sub">${fmtTime(r.time)}</div></td></tr>`).join("") + `</tbody></table></div>`
      : `<p class="hint">No documents attached to this batch or its sources yet.</p>`;
    const b = byId(id);
    const upload = canAttach(b)
      ? `<div class="upload-box"><b>Attach a document to batch #${id}</b>
          <div class="btn-row" style="margin-top:8px"><select id="docKind"><option>Lab report</option><option>Photo</option><option>Weighbridge slip</option><option>Delivery challan</option><option>Other</option></select>
          <input type="file" id="docFile"><button class="btn primary" id="btnUpload" data-id="${id}">Upload to IPFS + anchor on blockchain</button></div></div>`
      : "";
    return `<div class="panel"><h2>Documents <span class="role-tag">stored on IPFS</span></h2>
      <p class="hint">The file is stored on IPFS. Only its CID (a hash of the content) is written on the blockchain, so if even one byte of the file changes, the CID no longer matches.</p>${table}${upload}</div>`;
  }

  async function uploadDoc(id) {
    const f = $("#docFile").files[0];
    if (!f) return toast("Choose a file first.", "err");
    if (f.size > 10 * 1024 * 1024) return toast("File is larger than 10 MB.", "err");
    if (!walletProvider) return toast("Connect MetaMask first.", "err");
    try {
      toast("Uploading to IPFS…", "info");
      const r = await api("/api/ipfs/upload", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: f });
      toast("Stored on IPFS: " + r.cid.slice(0, 18) + "…", "ok");
      const res = await send("Anchor document on blockchain", "attachDocument", [id, r.cid, $("#docKind").value, f.name]);
      if (res && !res.error) showTrace(id);
    } catch (e) { toast("IPFS upload failed: " + e.message, "err"); }
  }

  // ---------- storage & analytics (SQL) ----------
  const miniTable = (cols, rows, empty = "No data yet.") => rows.length
    ? `<div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th>${esc(c[1])}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${cols.map((c) => `<td>${esc(r[c[0]] ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`
    : `<p class="hint">${empty}</p>`;
  const dur = (s) => (s == null ? "—" : s < 120 ? s + " s" : (s / 60).toFixed(1) + " min");
  const EXAMPLES = [
    ["Kilograms per stage", "SELECT status_name, COUNT(*) AS batches, SUM(weight_kg) AS kg FROM batches WHERE consumed=0 GROUP BY status_name"],
    ["Wet-grain rejections", "SELECT id, origin, weight_kg, moisture_bp/100.0 AS moisture_pct FROM batches WHERE status=2"],
    ["Who did what (movements)", "SELECT m.batch_id, m.status_name, u.name AS actor, u.role_name, m.note FROM movements m LEFT JOIN users u ON u.wallet=m.actor ORDER BY m.id DESC LIMIT 30"],
    ["Flour and its source grain", "SELECT p.child AS flour_or_blend, p.parent AS source, p.share_bp/100.0 AS share_pct FROM parents p ORDER BY p.child"],
    ["Documents on IPFS", "SELECT batch_id, kind, name, cid FROM documents"],
  ];

  async function renderStorage() {
    try {
      const [s, a] = await Promise.all([api("/api/storage"), api("/api/analytics")]);
      const t = s.sql.tables;
      $("#storageLayers").innerHTML = `
        <div class="layer chain"><h3>⛓️ Blockchain (Ganache)</h3>
          <div class="what">Source of truth: users and roles, batches, custody history, blend shares, document fingerprints (CIDs).</div>
          <ul><li>Block height: <b>${s.blockchain.block ?? "?"}</b></li><li>Contract: <span class="mono">${esc(short(s.blockchain.contract || "0x0000000000000000"))}</span></li><li>Events indexed: <b>${s.blockchain.events_indexed}</b></li></ul></div>
        <div class="layer sql"><h3>🗄️ SQL database (${esc(s.sql.engine)})</h3>
          <div class="what">Fast searchable copy of the blockchain data for dashboards and analytics. Can be deleted and rebuilt from the chain.</div>
          <ul><li>users: <b>${t.users}</b> · batches: <b>${t.batches}</b></li><li>movements: <b>${t.movements}</b> · documents: <b>${t.documents}</b></li>
          <li>sensor_readings: <b>${t.sensor_readings}</b> (next semester)</li><li>File: ${esc(s.sql.file)} (${(s.sql.bytes / 1024).toFixed(1)} KB)</li></ul></div>
        <div class="layer ipfs"><h3>📦 IPFS (Helia node)</h3>
          <div class="what">Stores big files: lab reports, photos, weighbridge slips. Only the CID is kept on the blockchain.</div>
          <ul><li>Status: <b>${s.ipfs.enabled ? "running" : "not running"}</b>${s.ipfs.error ? " (" + esc(s.ipfs.error) + ")" : ""}</li><li>Files stored: <b>${s.ipfs.files}</b> (${(s.ipfs.bytes / 1024).toFixed(1)} KB)</li><li>Folder: ${esc(s.ipfs.store)}</li></ul></div>`;
      $("#anGrade").innerHTML = miniTable([["label", "Quality"], ["batches", "Batches"], ["kg", "Total kg"]], a.gradeDistribution);
      const y = a.flourYield;
      $("#anYield").innerHTML = y && y.grain_kg ? `Flour yield: <b>${y.yield_pct} %</b> (${y.flour_kg} kg flour from ${y.grain_kg} kg grain)` : "Flour yield appears after the first milling.";
      $("#anStage").innerHTML = miniTable([["stage", "Stage reached"], ["samples", "Samples"], ["avg_seconds", "Avg time since previous step"]],
        a.stageSeconds.map((r) => ({ ...r, avg_seconds: dur(r.avg_seconds) })));
      $("#anFarmer").innerHTML = miniTable([["farmer", "Farmer"], ["batches", "Batches"], ["kg", "Total kg"], ["avg_moisture_pct", "Avg moisture %"], ["rejected", "Rejected"]], a.perFarmer);
      $("#anOrigin").innerHTML = miniTable([["origin", "Origin"], ["batches", "Batches"], ["kg", "Total kg"], ["avg_moisture_pct", "Avg moisture %"]], a.perOrigin);
    } catch (e) {
      $("#storageLayers").innerHTML = `<div class="notice err">The backend API is not reachable (${esc(e.message)}). Run the site with <b>npm start</b> so the SQL database and IPFS node are running.</div>`;
    }
  }

  async function runSql() {
    try {
      const r = await api("/api/sql", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: $("#sqlText").value }) });
      $("#sqlOut").innerHTML = r.rows.length
        ? `<div class="table-wrap"><table><thead><tr>${r.columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>${r.rows.map((row) => `<tr>${row.map((v) => `<td>${esc(v ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div><p class="hint">${r.rows.length} row(s)</p>`
        : `<p class="hint">Query ran: 0 rows.</p>`;
    } catch (e) { $("#sqlOut").innerHTML = `<div class="notice err">${esc(e.message)}</div>`; }
  }

  // ---------- audit ----------
  function describe(p) {
    const a = p.args;
    switch (p.name) {
      case "UserRegistered": return `${a.name} registered as ${ROLE[Number(a.role)]}`;
      case "UserStatusChanged": return `${nameOf(a.wallet)} ${a.active ? "activated" : "deactivated"}`;
      case "BatchCreated": return `Batch #${a.id} created for ${nameOf(a.farmer)} (${a.weightKg} kg declared)`;
      case "BatchInspected": return a.accepted ? `Batch #${a.id} passed: ${a.weightKg} kg, moisture ${pct(a.moistureBP)}, Grade ${GRADE[Number(a.grade)]}` : `Batch #${a.id} REJECTED: moisture ${pct(a.moistureBP)} is above 14 %`;
      case "StatusChanged": return `Batch #${a.id} → ${STATUS[Number(a.status)]} by ${nameOf(a.actor)}: ${a.note}`;
      case "BatchBlended": return `Blend #${a.childId} = [${a.parents.join(", ")}] shares [${a.sharesBP.map((s) => Number(s) / 100 + "%").join(", ")}], ${a.totalKg} kg`;
      case "Milled": return `Flour #${a.flourId} (${a.flourKg} kg) milled from #${a.sourceId}`;
      default: return "";
    }
  }

  async function renderAudit() {
    const logs = await rpc.getLogs({ address: cfg.address, fromBlock: 0, toBlock: "latest" });
    const times = {};
    for (const l of logs) if (!(l.blockNumber in times)) times[l.blockNumber] = (await rpc.getBlock(l.blockNumber)).timestamp;
    auditRows = logs.map((l) => {
      const p = reader.interface.parseLog({ topics: l.topics, data: l.data });
      return p ? { block: l.blockNumber, time: fmtTime(times[l.blockNumber]), name: p.name, details: describe(p), tx: l.transactionHash } : null;
    }).filter(Boolean).reverse();
    $("#auditTable tbody").innerHTML = auditRows.length
      ? auditRows.map((r) => `<tr><td>${r.block}</td><td class="mono">${r.time}</td><td><b>${r.name}</b></td><td>${esc(r.details)}</td><td class="mono">${short(r.tx)}</td></tr>`).join("")
      : `<tr><td colspan="5" class="empty">No events yet.</td></tr>`;
  }

  function downloadCsv() {
    const rows = [["block", "time", "event", "details", "tx"], ...auditRows.map((r) => [r.block, r.time, r.name, r.details, r.tx])];
    const csv = rows.map((r) => r.map((x) => '"' + String(x).replace(/"/g, '""') + '"').join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = "wheat_audit_log.csv";
    a.click();
  }

  // ---------- tabs & init ----------
  function switchTab(name) {
    document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === "tab-" + name));
    document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.tab === name));
    if (name === "audit") renderAudit();
    if (name === "storage") renderStorage();
  }

  function readHash() {
    const m = location.hash.match(/trace=(\d+)/);
    if (!m) return;
    switchTab("trace");
    $("#traceId").value = m[1];
    showTrace(m[1]);
  }

  async function init() {
    if (!cfg) { setStatus(false, "config.js missing"); showBanner("config.js not found. Run  npm start  (it deploys the contract and creates this file)."); return; }
    rpc = new ethers.JsonRpcProvider(cfg.rpc, undefined, { staticNetwork: true });
    reader = new ethers.Contract(cfg.address, cfg.abi, rpc);

    document.querySelectorAll("#tabs button").forEach((b) => b.addEventListener("click", () => switchTab(b.dataset.tab)));
    $("#btnConnect").addEventListener("click", () => connectWallet(true));
    $("#btnRefresh").addEventListener("click", refresh);
    $("#btnCsv").addEventListener("click", downloadCsv);
    $("#btnTrace").addEventListener("click", () => showTrace($("#traceId").value));
    $("#traceQuick").addEventListener("change", (e) => { if (e.target.value) { $("#traceId").value = e.target.value; showTrace(e.target.value); } });
    $("#work").addEventListener("click", handleWorkClick);
    $("#work").addEventListener("input", (e) => {
      if (e.target.classList.contains("in-m")) {
        const bp = Math.round(Number(e.target.value) * 100);
        const pv = e.target.parentElement.querySelector(".pv");
        pv.textContent = e.target.value === "" ? "" : bp > 1400 ? "→ REJECT" : "→ Grade " + GRADE[gradeOf(bp)];
        pv.style.color = bp > 1400 ? "var(--red)" : "var(--green-d)";
      }
    });
    $("#work").addEventListener("change", (e) => {
      if (e.target.classList.contains("blend-cb")) updateBlendPreview();
      if (e.target.id === "cbFarmer") { const o = e.target.selectedOptions[0]; if (o) $("#cbOrigin").value = o.dataset.loc || ""; }
    });
    $("#uPick").addEventListener("change", (e) => { if (e.target.value) $("#uAddr").value = e.target.value; });
    $("#btnAddUser").addEventListener("click", () => {
      const addr = $("#uAddr").value.trim(), name = $("#uName").value.trim();
      if (!ethers.isAddress(addr)) return toast("Enter a valid wallet address (0x…).", "err");
      if (!name) return toast("Enter the user's name.", "err");
      send(`Register ${name}`, "registerUser", [addr, name, $("#uOrg").value.trim(), $("#uLoc").value.trim(), Number($("#uRole").value)]).then((r) => {
        if (r && !r.error) ["#uAddr", "#uName", "#uOrg", "#uLoc"].forEach((s) => ($(s).value = ""));
      });
    });
    $("#userTable").addEventListener("click", (e) => {
      const b = e.target.closest("[data-uact]");
      if (b) send((b.dataset.uact === "off" ? "Deactivate " : "Activate ") + nameOf(b.dataset.addr), "setUserActive", [b.dataset.addr, b.dataset.uact === "on"]);
    });
    $("#btnStorageRefresh").addEventListener("click", renderStorage);
    $("#sqlExamples").innerHTML = EXAMPLES.map((e, i) => `<option value="${i}">${e[0]}</option>`).join("");
    $("#sqlText").value = EXAMPLES[0][1];
    $("#sqlExamples").addEventListener("change", (e) => { $("#sqlText").value = EXAMPLES[e.target.value][1]; });
    $("#btnSql").addEventListener("click", runSql);
    $("#traceResult").addEventListener("click", (e) => { const b = e.target.closest("#btnUpload"); if (b) uploadDoc(Number(b.dataset.id)); });
    window.addEventListener("hashchange", readHash);
    if (window.ethereum && window.ethereum.on) {
      window.ethereum.on("accountsChanged", () => location.reload());
      window.ethereum.on("chainChanged", () => location.reload());
    }
    await refresh();
    await connectWallet(false);
    readHash();
  }

  init();
})();
