import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for cross-environment replay protection
 * (EnvironmentReplayGuard).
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
      './contracts/bridge/environment-replay',
      './test/bridge/environment-replay',
    ],
    tests: './test/bridge/environment-replay',
    cache: './cache/environment-replay',
    artifacts: './artifacts/environment-replay',
  },
});
