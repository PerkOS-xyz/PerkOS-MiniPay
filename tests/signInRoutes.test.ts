// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { concat, encodeAbiParameters, encodeErrorResult, numberToHex, parseAbi, parseAbiParameters, size, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { parseSiweMessage } from "viem/siwe";

const { docs, createCustomToken, checkWalletAccess } = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  createCustomToken: vi.fn(async (uid: string) => `token-for-${uid}`),
  checkWalletAccess: vi.fn(async () => true),
}));

/** Firestore in memory. Transactions run one after another, as the real ones do on one document. */
vi.mock("../app/lib/firebaseAdmin", () => {
  type Ref = { path: string };
  const ref = (path: string) => ({
    path,
    set: async (data: Record<string, unknown>) => void docs.set(path, { ...data }),
  });
  let last: Promise<unknown> = Promise.resolve();
  return {
    adminAuth: () => ({ createCustomToken }),
    adminDb: () => ({
      doc: ref,
      runTransaction: (work: (tx: unknown) => Promise<unknown>) => {
        const run = last.then(() =>
          work({
            get: async ({ path }: Ref) => ({ exists: docs.has(path), data: () => docs.get(path) }),
            update: ({ path }: Ref, data: Record<string, unknown>) => void docs.set(path, { ...docs.get(path), ...data }),
          }),
        );
        last = run.catch(() => undefined);
        return run;
      },
    }),
  };
});
vi.mock("../app/lib/accessControl", () => ({ checkWalletAccess }));

import { GET as nonceRoute } from "../app/api/auth/nonce/route";
import { POST as signInRoute } from "../app/api/auth/wallet-signin/route";

const account = privateKeyToAccount(generatePrivateKey());
const address = account.address.toLowerCase();
let caller = 0;

const yes = numberToHex(1, { size: 32 });
const no = numberToHex(0, { size: 32 });
const reverted = (data: Hex = "0x") => ({ error: { code: 3, message: "execution reverted", data } });

/** What Base's node answers. */
let onBase: (method: string) => { result: Hex } | ReturnType<typeof reverted>;
/** Every address the server called. Any other than Base's node says yes. */
const called = new Set<string>();

vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
  called.add(new URL(url).origin);
  const { id, method } = JSON.parse(String(init.body ?? "{}"));
  return Response.json({ jsonrpc: "2.0", id, ...(url.startsWith("https://mainnet.base.org") ? onBase(method) : { result: yes }) });
});

/** One person, over a new connection each time: the proxy sends the port too. */
const from = () => ({ "x-forwarded-for": `10.0.0.${caller}:${40_000 + Math.floor(Math.random() * 20_000)}` });

async function ask(headers: Record<string, string> = { host: "anna.perkos.xyz" }) {
  const response = await nonceRoute(
    new NextRequest(`http://0.0.0.0:3000/api/auth/nonce?address=${account.address}`, { headers: { ...from(), ...headers } }),
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { nonce: string; message: string; expiresAt: string };
}

function signIn(nonce: string, signature: string) {
  return signInRoute(
    new NextRequest("http://0.0.0.0:3000/api/auth/wallet-signin", {
      method: "POST",
      headers: from(),
      body: JSON.stringify({ address: account.address, nonce, signature }),
    }),
  );
}

/** Change what was stored with a message, and try to sign in with it. */
async function signInAfter(change: Record<string, unknown>) {
  const { nonce, message } = await ask();
  const path = `auth_nonces/${address}/nonces/${nonce}`;
  docs.set(path, { ...docs.get(path), ...change });
  return signIn(nonce, await account.signMessage({ message }));
}

beforeEach(() => {
  caller += 1;
  docs.clear();
  createCustomToken.mockClear();
  checkWalletAccess.mockResolvedValue(true);
  onBase = () => reverted();
  called.clear();
});
afterEach(() => vi.unstubAllEnvs());

describe("the sign-in message", () => {
  it.each([
    { host: "anna.perkos.xyz" },
    { host: "cloud.perkos.xyz", origin: "https://cloud.perkos.xyz" },
    { host: "anna.perkos.xyz.evil.example" },
  ])("names this site, whoever asks: $host", async (headers) => {
    const { nonce, message, expiresAt } = await ask(headers as Record<string, string>);
    expect(message.split("\n")[0]).toBe("anna.perkos.xyz wants you to sign in with your Ethereum account:");
    expect(parseSiweMessage(message)).toMatchObject({
      domain: "anna.perkos.xyz",
      address: account.address,
      uri: "https://anna.perkos.xyz",
      version: "1",
      chainId: 42220,
      nonce,
      expirationTime: new Date(expiresAt),
    });
  });

  it("names localhost while developing, never in production", async () => {
    expect(parseSiweMessage((await ask({ host: "localhost:3000" })).message)).toMatchObject({
      domain: "localhost:3000",
      uri: "http://localhost:3000",
    });
    vi.stubEnv("NODE_ENV", "production");
    expect(parseSiweMessage((await ask({ host: "localhost:3000" })).message).domain).toBe("anna.perkos.xyz");
  });
});

describe("signing in", () => {
  it("opens one session per signed message, even with several requests at once", async () => {
    const { nonce, message } = await ask();
    const signature = await account.signMessage({ message });
    const answers = await Promise.all(Array.from({ length: 5 }, () => signIn(nonce, signature)));
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400, 400, 400, 400]);
    expect((await signIn(nonce, signature)).status).toBe(400);
    expect(createCustomToken.mock.calls).toEqual([[address, { walletAddress: address }]]);
  });

  it("gives a message one attempt: a wrong signature uses it up", async () => {
    const { nonce, message } = await ask();
    const stranger = privateKeyToAccount(generatePrivateKey());
    expect((await signIn(nonce, await stranger.signMessage({ message }))).status).toBe(401);
    expect((await signIn(nonce, await account.signMessage({ message }))).status).toBe(400);
    expect(createCustomToken).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "cloud.perkos.xyz", "perkos.xyz", "aeru.ai"])("refuses a message signed for another site or for none: %s", async (site) => {
    expect((await signInAfter({ site })).status).toBe(400);
    expect(createCustomToken).not.toHaveBeenCalled();
  });

  it.each([new Date(Date.now() - 1).toISOString(), "someday", undefined])("refuses a message that expired, or whose date cannot be read: %s", async (expiresAt) => {
    expect((await signInAfter({ expiresAt })).status).toBe(400);
    expect(createCustomToken).not.toHaveBeenCalled();
  });

  it("keeps out a wallet without access", async () => {
    checkWalletAccess.mockResolvedValue(false);
    expect((await signInAfter({})).status).toBe(403);
    expect(createCustomToken).not.toHaveBeenCalled();
  });

  it.each([
    { says: yes, status: 200 },
    { says: no, status: 401 },
  ])("asks a contract wallet on Base and nowhere else: $status", async ({ says, status }) => {
    const { nonce } = await ask();
    onBase = () => ({ result: says });
    expect((await signIn(nonce, `0x${"ab".repeat(96)}`)).status).toBe(status);
    expect([...called]).toEqual(["https://mainnet.base.org"]);
  });

  it("calls no address that a wallet's contract chooses", async () => {
    const { nonce } = await ask();
    const contract = `0x${"c0de".repeat(10)}` as const;
    // An ERC-8010 signature: the account is run by a contract, which is asked at the account's own address.
    const { r, s, yParity } = await account.signAuthorization({ address: contract, chainId: 8453, nonce: 0 });
    const run = encodeAbiParameters(parseAbiParameters("(uint256, address, uint256, uint8, uint256, uint256), address, bytes"), [
      [BigInt(8453), contract, BigInt(0), yParity!, BigInt(r), BigInt(s)],
      account.address,
      "0x",
    ]);
    const signature = concat([`0x${"ab".repeat(65)}`, run, numberToHex(size(run), { size: 32 }), `0x${"8010".repeat(16)}`]);
    // The contract answers "ask there and come back" (ERC-3668).
    const lookup = encodeErrorResult({
      abi: parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]),
      args: [account.address, ["http://10.0.0.1/{data}", "http://10.0.0.1/"], "0x", "0x00000000", "0x"],
    });
    onBase = (method) => (method === "eth_getCode" ? { result: `0xef0100${contract.slice(2)}` } : reverted(lookup));

    expect((await signIn(nonce, signature)).status).toBe(401);
    expect([...called]).toEqual(["https://mainnet.base.org"]);
  });

  it("limits attempts from one address", async () => {
    const nonce = "0".repeat(32);
    for (let i = 0; i < 30; i += 1) expect((await signIn(nonce, "0x00")).status).toBe(400);
    expect((await signIn(nonce, "0x00")).status).toBe(429);
    caller += 100;
    expect((await signIn(nonce, "0x00")).status).toBe(400);
  });

  it("limits the messages one address can ask for", async () => {
    for (let i = 0; i < 30; i += 1) await ask();
    const response = await nonceRoute(
      new NextRequest(`http://0.0.0.0:3000/api/auth/nonce?address=${account.address}`, { headers: from() }),
    );
    expect(response.status).toBe(429);
  });
});
