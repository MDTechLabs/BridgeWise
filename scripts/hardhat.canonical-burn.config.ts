import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for canonical-bridge-scoped burn authorization and
 * accounting safety (CanonicalBurnableWrappedToken, CanonicalBridgeBurnController).
 */
export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: '0.8.24',
    settings: {
      evmVersion: 'cancun',
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  paths: {
    sources: ['./contracts/bridge/canonical-burn', './test/bridge/canonical-burn'],
    tests: './test/bridge/canonical-burn',
    cache: './cache/canonical-burn',
    artifacts: './artifacts/canonical-burn',
  },
});
