import { defineConfig } from 'hardhat/config';
import hardhatToolboxMochaEthers from '@nomicfoundation/hardhat-toolbox-mocha-ethers';

/**
 * Scoped Hardhat config for route quote validity (RouteQuoteRegistry).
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
      './contracts/bridge/route-quote-validity',
      './test/bridge/route-quote-validity',
    ],
    tests: './test/bridge/route-quote-validity',
    cache: './cache/route-quote-validity',
    artifacts: './artifacts/route-quote-validity',
  },
});
