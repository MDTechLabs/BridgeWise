import { ethers } from 'ethers';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const coder = ethers.AbiCoder.defaultAbiCoder();

const SECP256K1_N = BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141');

const DOMAIN_TYPEHASH = ethers.id(
  'BridgeWiseDomain(string name,string version,uint256 sourceChainId,uint256 targetChainId,address bridgeAddress)',
);
const MESSAGE_TYPEHASH = ethers.id(
  'BridgeMessage(bytes32 messageId,address sender,address recipient,address token,uint256 amount,uint256 nonce,uint256 deadline,bytes32 payloadHash)',
);
const NAME_HASH = ethers.id('BridgeWise');
const VERSION_HASH = ethers.id('1');

function deriveMessageId(sourceChainId, targetChainId, sender, nonce) {
  return ethers.keccak256(
    coder.encode(
      ['uint256', 'uint256', 'address', 'uint256'],
      [sourceChainId, targetChainId, sender, nonce],
    ),
  );
}

function computeDomainSeparator(sourceChainId, targetChainId, bridgeAddress) {
  return ethers.keccak256(
    coder.encode(
      ['bytes32', 'bytes32', 'bytes32', 'uint256', 'uint256', 'address'],
      [DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, sourceChainId, targetChainId, bridgeAddress],
    ),
  );
}

function hashBridgeMessage(msg) {
  return ethers.keccak256(
    coder.encode(
      [
        'bytes32',
        'bytes32',
        'address',
        'address',
        'address',
        'uint256',
        'uint256',
        'uint256',
        'bytes32',
      ],
      [
        MESSAGE_TYPEHASH,
        msg.messageId,
        msg.sender,
        msg.recipient,
        msg.token,
        msg.amount,
        msg.nonce,
        msg.deadline,
        msg.payloadHash,
      ],
    ),
  );
}

function computeDigest(domainSeparator, structHash) {
  return ethers.keccak256(ethers.concat(['0x1901', domainSeparator, structHash]));
}

// Deterministic validator wallets sorted strictly ascending by address
const validatorWallets = [
  'bridgewise-cross-lang-validator-1',
  'bridgewise-cross-lang-validator-2',
  'bridgewise-cross-lang-validator-3',
].map((seed) => new ethers.Wallet(ethers.keccak256(ethers.toUtf8Bytes(seed))));

validatorWallets.sort((a, b) => (BigInt(a.address) < BigInt(b.address) ? -1 : 1));

function signDigest(digest) {
  return validatorWallets.map((w) => {
    const sig = w.signingKey.sign(digest);
    return {
      signer: w.address,
      r: sig.r,
      s: sig.s,
      v: sig.v,
    };
  });
}

function buildVector(spec) {
  const payloadHash = ethers.keccak256(spec.payloadHex);
  const messageId = deriveMessageId(
    spec.sourceChainId,
    spec.targetChainId,
    spec.sender,
    spec.nonce,
  );
  const message = {
    messageId,
    sender: spec.sender,
    recipient: spec.recipient,
    token: spec.token,
    amount: spec.amount.toString(),
    nonce: spec.nonce.toString(),
    deadline: spec.deadline.toString(),
    payloadHash,
  };
  const domainSeparator = computeDomainSeparator(
    spec.sourceChainId,
    spec.targetChainId,
    spec.bridgeAddress,
  );
  const structHash = hashBridgeMessage({
    ...message,
    amount: spec.amount,
    nonce: spec.nonce,
    deadline: spec.deadline,
  });
  const digest = computeDigest(domainSeparator, structHash);
  const signatures = signDigest(digest);

  return {
    id: spec.id,
    description: spec.description,
    domain: {
      name: 'BridgeWise',
      version: '1',
      sourceChainId: spec.sourceChainId.toString(),
      targetChainId: spec.targetChainId.toString(),
      bridgeAddress: spec.bridgeAddress,
    },
    payloadHex: spec.payloadHex,
    message,
    expected: {
      messageId,
      payloadHash,
      domainSeparator,
      structHash,
      digest,
    },
    signatures,
  };
}

const MAX_UINT256 = (1n << 256n) - 1n;

const vectors = [
  buildVector({
    id: 'standard-erc20-transfer',
    description: 'Standard ERC-20 transfer from Ethereum (1) to Arbitrum (42161)',
    sourceChainId: 1n,
    targetChainId: 42161n,
    bridgeAddress: '0x000000000000000000000000000000000000BEEF',
    sender: '0x1111111111111111111111111111111111111111',
    recipient: '0x2222222222222222222222222222222222222222',
    token: '0x3333333333333333333333333333333333333333',
    amount: 1_000_000_000_000_000_000n,
    nonce: 7n,
    deadline: 1_900_000_000n,
    payloadHex: ethers.hexlify(ethers.toUtf8Bytes('bridgewise:erc20:transfer')),
  }),
  buildVector({
    id: 'native-empty-payload',
    description: 'Native token transfer (token = address(0)) with empty 0x payload and nonce 0',
    sourceChainId: 10n,
    targetChainId: 8453n,
    bridgeAddress: '0x000000000000000000000000000000000000CAFE',
    sender: '0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    recipient: '0xBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    token: ethers.ZeroAddress,
    amount: 1n,
    nonce: 0n,
    deadline: 1_950_000_000n,
    payloadHex: '0x',
  }),
  buildVector({
    id: 'governance-max-boundaries',
    description: 'Boundary vector with max uint256 amount, max uint256 deadline, and multi-word payload',
    sourceChainId: 1n,
    targetChainId: 31337n,
    bridgeAddress: '0x000000000000000000000000000000000000DEAD',
    sender: '0x1234567890AbcdEF1234567890aBcdef12345678',
    recipient: '0x9999999999999999999999999999999999999999',
    token: '0x4444444444444444444444444444444444444444',
    amount: MAX_UINT256,
    nonce: 42n,
    deadline: MAX_UINT256,
    payloadHex: '0x' + 'ab'.repeat(96),
  }),
  buildVector({
    id: 'reverse-lane-domain-separation',
    description: 'Exact reverse lane of standard-erc20-transfer (42161 -> 1) verifying domain separation',
    sourceChainId: 42161n,
    targetChainId: 1n,
    bridgeAddress: '0x000000000000000000000000000000000000BEEF',
    sender: '0x1111111111111111111111111111111111111111',
    recipient: '0x2222222222222222222222222222222222222222',
    token: '0x3333333333333333333333333333333333333333',
    amount: 1_000_000_000_000_000_000n,
    nonce: 7n,
    deadline: 1_900_000_000n,
    payloadHex: ethers.hexlify(ethers.toUtf8Bytes('bridgewise:erc20:transfer')),
  }),
  buildVector({
    id: 'sibling-deployment-isolation',
    description: 'Same lane as standard-erc20-transfer with a different bridgeAddress',
    sourceChainId: 1n,
    targetChainId: 42161n,
    bridgeAddress: '0x000000000000000000000000000000000000F00D',
    sender: '0x1111111111111111111111111111111111111111',
    recipient: '0x2222222222222222222222222222222222222222',
    token: '0x3333333333333333333333333333333333333333',
    amount: 1_000_000_000_000_000_000n,
    nonce: 7n,
    deadline: 1_900_000_000n,
    payloadHex: ethers.hexlify(ethers.toUtf8Bytes('bridgewise:erc20:transfer')),
  }),
];

// Derive a high-s malleable variant of the first signature of vector[0]
const sig0 = vectors[0].signatures[0];
const highS = '0x' + (SECP256K1_N - BigInt(sig0.s)).toString(16).padStart(64, '0');
const flippedV = sig0.v === 27 ? 28 : 27;

const output = {
  specVersion: 1,
  generator: 'scripts/generate-message-hashing-vectors.mjs',
  constants: {
    domainName: 'BridgeWise',
    domainVersion: '1',
    domainNameHash: NAME_HASH,
    domainVersionHash: VERSION_HASH,
    bridgeWiseDomainTypehash: DOMAIN_TYPEHASH,
    bridgeMessageTypehash: MESSAGE_TYPEHASH,
  },
  validators: validatorWallets.map((w) => w.address),
  threshold: 2,
  vectors,
  negativeVectors: {
    malleableHighS: {
      baseVectorId: vectors[0].id,
      signer: sig0.signer,
      r: sig0.r,
      s: highS,
      v: flippedV,
    },
    tamperedPayloadHex: '0xdeadbeef',
    wrongTargetChainId: '999999',
  },
};

const outDir = path.resolve(__dirname, '../test/bridge/message-hashing/vectors');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'canonical-message-hashing-vectors.json');
fs.writeFileSync(outFile, JSON.stringify(output, null, 2) + '\n');
console.log(`Wrote ${vectors.length} canonical message hashing vectors to ${outFile}`);
