import { randomUUID } from "node:crypto";
import type { WriteStatement } from "../../src/rehearsal/writers.ts";
import { idOf } from "../seeding.ts";
import { insertInto, updateById, type Row } from "../statements.ts";
import { TableName } from "../tables.ts";

const POOL = 100;

// The seed leaves user number 7 of every ten without a verified email, and number 5 is neither a ghost nor a twin.
const unverified = (n: number): string => idOf("user", (n % POOL) * 10 + 7);
const registered = (n: number): string => idOf("user", (n % POOL) * 10 + 5);

// The random part keeps the unique username free when the writers start again from 1.
const typedAddress = (n: number): string => `New.User.${n}.${randomUUID()}@Example.com`;

const signUp = (address: string): Row => ({ authMethods: ["email"], username: address, email: address, isGhost: false });

const updates: WriteStatement[] = [
  // auth-signup-service.ts, verifyEmailSignup (userDAL.updateById), the same in both releases.
  updateById("verify-email", TableName.Users, () => ({ isEmailVerified: true }), unverified),
  // auth-login-service.ts, loginExchangeClientProof (userDAL.updateById), the same in both releases.
  updateById("login", TableName.Users, () => ({ consecutiveFailedPasswordAttempts: 0 }), registered),
];

export const oldWriters: WriteStatement[] = [
  // auth-signup-service.ts, beginEmailSignupProcess (userDAL.create): the address as the user typed it.
  insertInto("sign-up", TableName.Users, (n) => signUp(typedAddress(n))),
  ...updates,
];

export const newWriters: WriteStatement[] = [
  // auth-signup-service.ts, beginEmailSignupProcess (userDAL.create): the address in lower case.
  insertInto("sign-up", TableName.Users, (n) => signUp(typedAddress(n).toLowerCase())),
  ...updates,
];
