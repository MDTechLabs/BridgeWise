import { expect } from 'chai';
import { network } from 'hardhat';

const { ethers } = await network.connect();

async function deployFixture() {
  const [admin, user, outsider] = await ethers.getSigners();
  const Token = await ethers.getContractFactory('MockAllowlistToken');
  const token = await Token.deploy();
  await token.waitForDeployment();

  const Registry = await ethers.getContractFactory('CanonicalAssetRegistry');
  const registry = await Registry.deploy(admin.address);
  await registry.waitForDeployment();

  await token.mint(user.address, ethers.parseEther('1000'));
  await token.connect(user).approve(await registry.getAddress(), ethers.MaxUint256);

  return { registry, token, admin, user, outsider };
}

describe('CanonicalAssetRegistry', function () {
  it('keeps identity stable across metadata updates', async function () {
    const { registry, token, admin } = await deployFixture();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const expected = await registry.identityFor(chainId, await token.getAddress());

    await registry
      .connect(admin)
      .registerAsset(await token.getAddress(), 'OLD', 'Old Name', 18);
    expect(await registry.identityByToken(await token.getAddress())).to.equal(expected);

    await registry.connect(admin).updateMetadata(expected, 'NEW', 'New Name', 6);

    const asset = await registry.getAsset(expected);
    expect(asset.symbol).to.equal('NEW');
    expect(asset.name).to.equal('New Name');
    expect(asset.decimals).to.equal(6);
    expect(asset.metadataVersion).to.equal(2n);
    expect(asset.token).to.equal(await token.getAddress());
    expect(asset.chainId).to.equal(chainId);
    expect(await registry.identityByToken(await token.getAddress())).to.equal(expected);
    expect(await registry.identityFor(chainId, await token.getAddress())).to.equal(
      expected,
    );
  });

  it('binds identity to the chain and token address', async function () {
    const { registry, token } = await deployFixture();
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const here = await registry.identityFor(chainId, await token.getAddress());
    const otherChain = await registry.identityFor(chainId + 1n, await token.getAddress());
    const otherToken = await registry.identityFor(
      chainId,
      ethers.Wallet.createRandom().address,
    );
    expect(here).to.not.equal(otherChain);
    expect(here).to.not.equal(otherToken);
  });

  it('rejects duplicate registration and unknown assets', async function () {
    const { registry, token, admin } = await deployFixture();
    await registry
      .connect(admin)
      .registerAsset(await token.getAddress(), 'TKN', 'Token', 18);
    await expect(
      registry.connect(admin).registerAsset(await token.getAddress(), 'TKN', 'Token', 18),
    ).to.be.revertedWithCustomError(registry, 'AssetAlreadyRegistered');

    const unknown = ethers.hexlify(ethers.randomBytes(32));
    await expect(registry.getAsset(unknown)).to.be.revertedWithCustomError(
      registry,
      'UnknownAsset',
    );
    await expect(
      registry.connect(admin).updateMetadata(unknown, 'X', 'X', 18),
    ).to.be.revertedWithCustomError(registry, 'UnknownAsset');
  });

  it('restricts metadata updates to the admin', async function () {
    const { registry, token, admin, outsider } = await deployFixture();
    await registry
      .connect(admin)
      .registerAsset(await token.getAddress(), 'TKN', 'Token', 18);
    const identity = await registry.identityByToken(await token.getAddress());
    await expect(
      registry.connect(outsider).updateMetadata(identity, 'X', 'X', 18),
    ).to.be.revertedWithCustomError(registry, 'NotAdmin');
  });

  it('keeps escrow accounting keyed by identity across a metadata refresh', async function () {
    const { registry, token, admin, user } = await deployFixture();
    await registry
      .connect(admin)
      .registerAsset(await token.getAddress(), 'TKN', 'Token', 18);
    const identity = await registry.identityByToken(await token.getAddress());

    await registry.connect(user).lockAsset(identity, ethers.parseEther('100'));
    await registry.connect(admin).updateMetadata(identity, 'TKN2', 'Token v2', 6);

    expect(await registry.lockedBy(identity, user.address)).to.equal(
      ethers.parseEther('100'),
    );
    expect(await registry.totalLocked(identity)).to.equal(ethers.parseEther('100'));

    await registry.connect(user).releaseAsset(identity, ethers.parseEther('40'));
    expect(await registry.lockedBy(identity, user.address)).to.equal(
      ethers.parseEther('60'),
    );
  });
});
