// Wipes the saved blockchain so you can start fresh:  npm run reset
const fs = require("fs"), path = require("path");
for (const p of [".chaindata", "frontend/config.js", "ACCOUNTS.txt", "data"]) fs.rmSync(path.join(__dirname, "..", p), { recursive: true, force: true });
console.log("Blockchain data deleted. Run  npm start  for a fresh chain.");
console.log("Also in MetaMask: Settings > Advanced > Clear activity tab data (for each account).");
