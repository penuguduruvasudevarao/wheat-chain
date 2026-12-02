// ONE command to run everything:  npm start
// 1) starts Ganache (saved to disk)  2) deploys contract + demo users (first time only)  3) starts the website
const { spawn, execSync } = require("child_process");
const net = require("net");
const fs = require("fs");
const path = require("path");
const chain = require("./chain.config.js");
const { ethers } = require("ethers");
const isWin = process.platform === "win32";
const rpc = `http://127.0.0.1:${chain.PORT}`;

function portOpen(port) {
  return new Promise((res) => {
    const s = net.connect(port, "127.0.0.1");
    s.on("connect", () => { s.destroy(); res(true); });
    s.on("error", () => { s.destroy(); res(false); });
  });
}
async function rpcCall(method, params) {
  const r = await fetch(rpc, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await r.json()).result;
}

(async () => {
  let ganache = null;
  if (await portOpen(chain.PORT)) {
    console.log(`Found a blockchain already running on port ${chain.PORT} (Ganache app?). Checking it...`);
    try {
      const cid = parseInt(await rpcCall("eth_chainId", []), 16);
      const accs = await rpcCall("eth_accounts", []);
      const first = ethers.HDNodeWallet.fromPhrase(chain.MNEMONIC, "", "m/44'/60'/0'/0/0").address.toLowerCase();
      const problems = [];
      if (cid !== chain.CHAIN_ID) problems.push(`Chain ID is ${cid} but this project expects ${chain.CHAIN_ID}. Fix: change CHAIN_ID in chain.config.js to ${cid} (and use ${cid} in MetaMask).`);
      if (accs.length < 10) problems.push(`Ganache has only ${accs.length} accounts, but 10 are needed. Fix: Ganache > Settings > Accounts & Keys > Total accounts = 12.`);
      if (!accs.length || accs[0].toLowerCase() !== first) problems.push("Ganache's wallet phrase (MNEMONIC) is different from the one in chain.config.js.\n    Fix: copy the MNEMONIC shown at the top of the Ganache Accounts page and paste it into chain.config.js (replace the MNEMONIC text), then run npm start again.");
      if (problems.length) {
        console.log("\nCannot continue:\n  - " + problems.join("\n  - ") + "\n");
        process.exit(1);
      }
      console.log("Ganache settings match. Using it.");
    } catch (e) { console.log("Could not read the blockchain on port " + chain.PORT + ": " + e.message); process.exit(1); }
  } else {
    console.log("Starting Ganache blockchain (data saved in .chaindata)...");
    const cmd = `npx ganache --server.port ${chain.PORT} --chain.chainId ${chain.CHAIN_ID} --wallet.mnemonic "${chain.MNEMONIC}" ` +
      `--wallet.totalAccounts ${chain.ACCOUNTS} --database.dbPath .chaindata --miner.blockGasLimit 30000000 --logging.quiet true`;
    ganache = spawn(cmd, { shell: true, stdio: "ignore" });
    for (let i = 0; i < 200 && !(await portOpen(chain.PORT)); i++) await new Promise((r) => setTimeout(r, 300));
    if (!(await portOpen(chain.PORT))) { console.log("Ganache did not start."); process.exit(1); }
  }
  const stop = () => {
    try { if (ganache) (isWin ? execSync(`taskkill /pid ${ganache.pid} /T /F`, { stdio: "ignore" }) : ganache.kill()); } catch (e) {}
    process.exit(0);
  };
  process.on("SIGINT", stop); process.on("SIGTERM", stop);

  // deploy only if no contract is there yet
  let needDeploy = true;
  const cfgPath = path.join(__dirname, "frontend", "config.js");
  if (fs.existsSync(cfgPath)) {
    try {
      const addr = fs.readFileSync(cfgPath, "utf8").match(/"address":\s*"(0x[0-9a-fA-F]{40})"/)[1];
      needDeploy = (await rpcCall("eth_getCode", [addr, "latest"])) === "0x";
    } catch (e) {}
  }
  if (needDeploy) {
    console.log("Deploying contract and registering demo users...");
    try { execSync("npx hardhat run scripts/deploy.js --network ganache", { stdio: "inherit" }); }
    catch (e) { console.log("Deploy failed."); return stop(); }
  } else console.log("Contract already deployed. Reusing saved blockchain data.");

  require("./server.js");
  console.log("Keep this window open. Press Ctrl+C to stop.");
})();
