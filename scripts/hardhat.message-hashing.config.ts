import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for cross-language canonical message hashing vectors
 * (CanonicalMessageHasher).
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
    sources: ['./contracts/bridge/message-hashing'],
    tests: './test/bridge/message-hashing',
    cache: './cache/message-hashing',
    artifacts: './artifacts/message-hashing',
  },
});
