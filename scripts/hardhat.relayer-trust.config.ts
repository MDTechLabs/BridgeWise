import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for the message verification & relayer trust contracts
 * (issues #1621, #1624, #1625, and #1626).
 */
export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: '0.8.24',
    settings: {
      evmVersion: 'cancun',
      viaIR: true,
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  paths: {
    sources: [
      './contracts/bridge/relayer-rate-limit',
      './contracts/bridge/source-finality',
      './contracts/bridge/proof-versioning',
      './contracts/bridge/merkle-proof',
      './test/bridge/source-finality',
    ],
    tests: {
      mocha: './test/bridge',
      solidity: './test/bridge/source-finality',
    },
    cache: './cache/relayer-trust',
    artifacts: './artifacts/relayer-trust',
  },
});
