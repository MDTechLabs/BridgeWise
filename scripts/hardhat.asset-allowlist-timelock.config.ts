import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for the bridgeable-asset allowlist timelock
 * (AssetAllowlistTimelock).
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
      './contracts/bridge/asset-allowlist-timelock',
      './test/bridge/asset-allowlist-timelock',
    ],
    tests: './test/bridge/asset-allowlist-timelock',
    cache: './cache/asset-allowlist-timelock',
    artifacts: './artifacts/asset-allowlist-timelock',
  },
});
