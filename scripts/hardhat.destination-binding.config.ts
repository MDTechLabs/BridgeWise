import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for destination contract and bridge-domain binding
 * (DestinationBindingVerifier).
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
      './contracts/bridge/destination-binding',
      './test/bridge/destination-binding',
    ],
    tests: './test/bridge/destination-binding',
    cache: './cache/destination-binding',
    artifacts: './artifacts/destination-binding',
  },
});
