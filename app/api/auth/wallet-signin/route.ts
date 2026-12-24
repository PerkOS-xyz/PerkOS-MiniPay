import { NextRequest, NextResponse } from "next/server";
import { createPublicClient, http, type Address, type Hex } from "viem";
import { base } from "viem/chains";
import { adminAuth, adminDb } from "@/app/lib/firebaseAdmin";
import { checkWalletAccess } from "@/app/lib/accessControl";
import { clientIp, rateLimited } from "@/app/lib/rateLimit";
import { isSignInSite } from "@/app/lib/signInMessage";

export const runtime = "nodejs";

// A wallet with its own key (every MiniPay wallet) needs no network. A contract
// wallet answers for itself, on Base only: on another network the same address
// can be someone else's, or still obey a key its owner removed.
// ccipRead off: a contract must not choose which address this server calls.
const baseClient = createPublicClient({ chain: base, transport: http(), ccipRead: false });

/**
 * Take a nonce out of use and return the message issued with it, or null when
 * it cannot be used. In a transaction, so of several requests with the same
 * nonce only one goes on.
 */
async function claimMessage(address: string, nonce: string): Promise<string | null> {
  const db = adminDb();
  const ref = db.doc(`auth_nonces/${address}/nonces/${nonce}`);
  return db.runTransaction(async (tx) => {
    const issued = (await tx.get(ref)).data();
    if (!issued || issued.consumed || !isSignInSite(issued.site)) return null;
    if (!(Date.parse(issued.expiresAt) > Date.now())) return null;
    tx.update(ref, { consumed: true, consumedAt: new Date().toISOString() });
    return issued.message as string;
  });
}

export async function POST(req: NextRequest) {
  if (rateLimited(`signin:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
  }

  const body = (await req.json().catch(() => null)) as {
    address?: string;
    nonce?: string;
    signature?: string;
  } | null;

  const address = (body?.address ?? "").toLowerCase();
  const nonce = body?.nonce ?? "";
  const signature = body?.signature ?? "";

  if (!/^0x[a-f0-9]{40}$/.test(address) || !/^[a-f0-9]{32}$/.test(nonce) || !/^0x[a-fA-F0-9]+$/.test(signature)) {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  const message = await claimMessage(address, nonce);
  if (!message) {
    return NextResponse.json(
      { error: "This sign-in message was already used or has expired. Please sign in again." },
      { status: 400 },
    );
  }

  const ok = await baseClient
    .verifyMessage({ address: address as Address, message, signature: signature as Hex })
    .catch(() => false);
  if (!ok) return NextResponse.json({ error: "Signature verification failed." }, { status: 401 });

  if (!(await checkWalletAccess(address))) {
    return NextResponse.json({ error: "This wallet isn't on the access list yet." }, { status: 403 });
  }

  const token = await adminAuth().createCustomToken(address, { walletAddress: address });

  return NextResponse.json({ token });
}
