// Deploys the contract to Ganache, registers demo users, writes frontend/config.js and ACCOUNTS.txt
const { ethers, artifacts } = require("hardhat");
const fs = require("fs");
const path = require("path");
const chain = require("../chain.config.js");

// account index -> [name, organisation, location, role]
const ROLE = { Farmer: 2, Inspector: 3, Gateway: 4, Transporter: 5, SiloOperator: 6, Miller: 7, Distributor: 8, Retailer: 9 };
const USERS = {
  1: ["Ramesh Patil", "Patil Farms", "Nashik, Maharashtra", ROLE.Farmer],
  2: ["Suresh Jadhav", "Jadhav Agro", "Pune, Maharashtra", ROLE.Farmer],
  3: ["Dr. Meena Kulkarni", "State Grain Quality Lab", "Pune", ROLE.Inspector],
  4: ["Silo IoT Gateway GW-01", "DIAT IoT Lab", "Pune", ROLE.Gateway],
  5: ["Vikram Logistics", "Vikram Transport Co.", "Pune", ROLE.Transporter],
  6: ["Anita Shinde", "Central Silo Warehouse", "Pune", ROLE.SiloOperator],
  7: ["Rajesh Gupta", "Gupta Flour Mills", "Pune", ROLE.Miller],
  8: ["Sunil Traders", "Sunil Agro Distributors", "Mumbai", ROLE.Distributor],
  9: ["Fresh Basket Store", "Fresh Basket Retail", "Mumbai", ROLE.Retailer],
};
const ROLE_NAMES = { 0: "ADMIN", 1: "Farmer", 2: "Farmer", 3: "Quality Inspector", 4: "IoT Gateway", 5: "Transporter", 6: "Silo Operator", 7: "Miller", 8: "Distributor", 9: "Retailer", 10: "(unregistered - use to add a new user)", 11: "(unregistered - use to add a new user)" };

async function main() {
  const signers = await ethers.getSigners();
  const c = await (await ethers.getContractFactory("WheatSupplyChain")).deploy();
  await c.waitForDeployment();
  const address = await c.getAddress();
  console.log("Contract deployed at:", address);

  for (const [i, [name, org, loc, role]] of Object.entries(USERS)) {
    await (await c.registerUser(signers[i].address, name, org, loc, role)).wait();
    console.log(`  registered #${i}  ${name}`);
  }

  const art = await artifacts.readArtifact("WheatSupplyChain");
  const cfg = {
    address, abi: art.abi,
    rpc: `http://127.0.0.1:${chain.PORT}`,
    chainId: chain.CHAIN_ID,
    chainIdHex: "0x" + chain.CHAIN_ID.toString(16),
    chainName: "Ganache Local (WheatChain)",
  };
  fs.writeFileSync(path.join(__dirname, "..", "frontend", "config.js"), "window.WHEAT_CONFIG = " + JSON.stringify(cfg, null, 2) + ";\n");

  // Accounts file for importing into MetaMask
  let txt = "WHEATCHAIN TEST ACCOUNTS (Ganache). These keys are PUBLIC test keys: never use them on a real network.\n";
  txt += `Network name : ${cfg.chainName}\nRPC URL      : ${cfg.rpc}\nChain ID     : ${chain.CHAIN_ID}\nSymbol       : ETH\n`;
  txt += `Contract     : ${address}\n\nIn MetaMask: click account icon -> Add account or hardware wallet -> Import account -> paste the private key.\n\n`;
  for (let i = 0; i < chain.ACCOUNTS; i++) {
    const w = ethers.HDNodeWallet.fromPhrase(chain.MNEMONIC, "", `m/44'/60'/0'/0/${i}`);
    const who = USERS[i] ? ` - ${USERS[i][0]}` : "";
    txt += `Account ${i}: ${ROLE_NAMES[i]}${who}\n  Address     : ${w.address}\n  Private key : ${w.privateKey}\n\n`;
  }
  fs.writeFileSync(path.join(__dirname, "..", "ACCOUNTS.txt"), txt);
  console.log("Wrote frontend/config.js and ACCOUNTS.txt");
}
main().catch((e) => { console.error(e); process.exit(1); });
