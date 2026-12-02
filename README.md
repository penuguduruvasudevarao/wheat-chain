# WheatChain – Role-based Blockchain Wheat Traceability
Solidity smart contract + Ganache blockchain + MetaMask wallets + web interface.
IoT sensors are SIMULATED this semester (the "IoT Gateway" role is ready for the real device next semester).

## Run
    npm install      (first time only, needs internet)
    npm start        (starts Ganache, deploys contract + demo users, starts website)
Open http://localhost:3000 and keep the terminal open. Ctrl+C stops it.
The blockchain is saved in the .chaindata folder, so your data is still there next time.
`npm run reset` deletes everything and starts a fresh chain.

## Using the Ganache desktop app instead of the built-in Ganache
1. Open Ganache > New workspace (Ethereum). Name it WheatChain.
2. Settings > Accounts & Keys: paste the MNEMONIC from chain.config.js and set Total accounts = 12
   (or leave Ganache's own mnemonic and copy it into chain.config.js instead). Settings > Server: port 7545.
3. Save workspace, keep Ganache open, then run `npm start`. It detects the running Ganache, checks the settings
   and tells you exactly what to fix if something does not match.

## MetaMask setup
1. Install the MetaMask extension (Chrome) and create a wallet.
2. Open the website and click "Connect MetaMask": it adds the network automatically
   (Ganache Local, RPC http://127.0.0.1:7545, Chain ID 1337, symbol ETH).
3. Open ACCOUNTS.txt (created by npm start). In MetaMask: account icon > Add account or hardware wallet >
   Import account > paste a private key. Import one account per role you want to try.
4. Switch the account in MetaMask to change role. The page reloads and shows that person's screen.
If MetaMask says "nonce too high" after a reset: MetaMask > Settings > Advanced > Clear activity tab data.

## Roles (account number in ACCOUNTS.txt)
 0 Admin               register users, activate/deactivate, create batch for a farmer
 1,2 Farmer            create own batch
 3 Quality Inspector   verify weight, test moisture (A <=12%, B <=14%, >14% rejected)
 4 IoT Gateway         same as inspector but for the sensor device (next semester)
 5 Transporter         pick up inspected batches
 6 Silo Operator       receive at silo, blend (mass-balance)
 7 Miller              receive at mill, mill flour, dispatch to distributor
 8 Distributor         dispatch flour to retailer
 9 Retailer            receives flour
 10, 11                unregistered: use them to demo "Admin registers a new user"
Consumers need no wallet: Trace & QR tab.

## Where the data is stored (three layers)
| Layer | Technology | What it holds |
|---|---|---|
| Blockchain | Ganache (saved in .chaindata) | Source of truth: users + roles, batches, custody history, blend shares, document CIDs |
| SQL database | SQLite via sql.js (data/wheat.db) | Searchable copy built automatically from blockchain events: dashboards, analytics, SQL console. Can be deleted and rebuilt. Has an empty sensor_readings table for next semester's IoT data |
| IPFS | Helia node (data/ipfs-blocks) | Files: lab reports, photos, weighbridge slips. Only the file's CID (hash) is written on the blockchain |
Open the "Storage & Analytics" tab to see all three live. Attach files in the "Trace & QR" tab (Admin, Inspector, IoT Gateway, farmer of the batch, or current holder).
Note: this IPFS node runs locally on your laptop. Files are not copied to the public IPFS network unless you connect/pin them to one.

## Other commands
    npx hardhat test                  66 automatic tests + gas report
    npx hardhat run scripts/demo.js   console demo with result tables
