import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for canonical asset identity
 * (CanonicalAssetRegistry).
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
      './contracts/bridge/canonical-asset-registry',
      './test/bridge/canonical-asset-registry',
    ],
    tests: './test/bridge/canonical-asset-registry',
    cache: './cache/canonical-asset-registry',
    artifacts: './artifacts/canonical-asset-registry',
  },
});
