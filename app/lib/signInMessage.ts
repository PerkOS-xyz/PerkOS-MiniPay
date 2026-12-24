/**
 * The message a wallet signs to sign in, in the standard format (EIP-4361).
 *
 * Its first line names this site. Wallets compare that name with the page they
 * are on, so a copy of our sign-in on another site makes the wallet warn the
 * person before they sign. Only messages that name this site are accepted here.
 */

import type { Address } from "viem";
import { celo } from "viem/chains";
import { createSiweMessage } from "viem/siwe";

const SITE = "anna.perkos.xyz";
const LOCAL_SITE = /^(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

export function isSignInSite(site: unknown): site is string {
  if (site === SITE) return true;
  return process.env.NODE_ENV !== "production" && typeof site === "string" && LOCAL_SITE.test(site);
}

/** This site, or the local address while developing. Never what the caller says. */
export function signInSite(request: Request): string {
  const host = request.headers.get("host")?.toLowerCase();
  return isSignInSite(host) ? host : SITE;
}

export function signInMessage(input: {
  address: Address;
  site: string;
  nonce: string;
  issuedAt: Date;
  expiresAt: Date;
}): string {
  return createSiweMessage({
    domain: input.site,
    address: input.address,
    statement: "Sign in to PerkOS. This is free and does not authorize any transaction.",
    uri: `${LOCAL_SITE.test(input.site) ? "http" : "https"}://${input.site}`,
    version: "1",
    chainId: celo.id,
    nonce: input.nonce,
    issuedAt: input.issuedAt,
    expirationTime: input.expiresAt,
  });
}
