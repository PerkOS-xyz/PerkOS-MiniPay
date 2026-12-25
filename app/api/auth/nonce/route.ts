import { NextRequest, NextResponse } from "next/server";
import { randomBytes } from "crypto";
import type { Address } from "viem";
import { adminDb } from "@/app/lib/firebaseAdmin";
import { clientIp, rateLimited } from "@/app/lib/rateLimit";
import { signInMessage, signInSite } from "@/app/lib/signInMessage";

export const runtime = "nodejs";

const NONCE_TTL_MS = 5 * 60 * 1000;

export async function GET(req: NextRequest) {
  if (rateLimited(`nonce:${clientIp(req)}`, 30, 60_000)) {
    return NextResponse.json({ error: "Too many attempts. Try again in a minute." }, { status: 429 });
  }

  const address = (req.nextUrl.searchParams.get("address") ?? "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(address)) {
    return NextResponse.json({ error: "Invalid wallet address." }, { status: 400 });
  }

  const nonce = randomBytes(16).toString("hex");
  const site = signInSite(req);
  const issuedAt = new Date();
  const expiresAt = new Date(issuedAt.getTime() + NONCE_TTL_MS);
  const message = signInMessage({ address: address as Address, site, nonce, issuedAt, expiresAt });

  await adminDb()
    .doc(`auth_nonces/${address}/nonces/${nonce}`)
    .set({
      address,
      nonce,
      site,
      message,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      consumed: false,
    });

  return NextResponse.json({ nonce, message, expiresAt: expiresAt.toISOString() });
}
