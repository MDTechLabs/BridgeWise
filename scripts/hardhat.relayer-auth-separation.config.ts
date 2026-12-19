import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for separating relayer transport identity from
 * cryptographic message authorization (RelayerAuthorizationBoundary).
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
    sources: ['./contracts/bridge/relayer-auth-separation'],
    tests: './test/bridge/relayer-auth-separation',
    cache: './cache/relayer-auth-separation',
    artifacts: './artifacts/relayer-auth-separation',
  },
});
