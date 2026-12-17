import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for non-transferable token recovery
 * (BlacklistSafeEscrow).
 */
export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: '0.8.24',
    settings: {
      evmVersion: 'cancun',
      optimizer: { enabled: true, runs: 200 },
    },
  },
  paths: {
    sources: [
      './contracts/bridge/blacklist-safe-escrow',
      './test/bridge/blacklist-safe-escrow',
    ],
    tests: './test/bridge/blacklist-safe-escrow',
    cache: './cache/blacklist-safe-escrow',
    artifacts: './artifacts/blacklist-safe-escrow',
  },
});
