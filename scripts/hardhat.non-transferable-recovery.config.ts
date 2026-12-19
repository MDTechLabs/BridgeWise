import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for non-transferable token recovery
 * (NonTransferableRecovery).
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
      './contracts/bridge/non-transferable-recovery',
      './test/bridge/non-transferable-recovery',
    ],
    tests: './test/bridge/non-transferable-recovery',
    cache: './cache/non-transferable-recovery',
    artifacts: './artifacts/non-transferable-recovery',
  },
});
