import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for signature ordering and duplicate-signer rejection
 * (SignatureOrderingVerifier).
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
    sources: ['./contracts/bridge/signature-ordering', './test/bridge/signature-ordering'],
    tests: './test/bridge/signature-ordering',
    cache: './cache/signature-ordering',
    artifacts: './artifacts/signature-ordering',
  },
});
