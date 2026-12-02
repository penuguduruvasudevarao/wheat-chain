require("@nomicfoundation/hardhat-toolbox");
const chain = require("./chain.config.js");

module.exports = {
  solidity: {
    version: "0.8.20",
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris" },
  },
  networks: {
    ganache: {
      url: `http://127.0.0.1:${chain.PORT}`,
      chainId: chain.CHAIN_ID,
      accounts: { mnemonic: chain.MNEMONIC, count: chain.ACCOUNTS },
    },
  },
  gasReporter: { enabled: true, currency: "USD" },
};
