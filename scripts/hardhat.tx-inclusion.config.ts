import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for source transaction & receipt inclusion verification
 * (SourceTxInclusionVerifier).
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
    sources: ['./contracts/bridge/tx-inclusion'],
    tests: './test/bridge/tx-inclusion',
    cache: './cache/tx-inclusion',
    artifacts: './artifacts/tx-inclusion',
  },
});
