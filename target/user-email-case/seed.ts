import { fill, idSql, insertRows } from "../seeding.ts";
import { TableName } from "../tables.ts";

/** Every seeded user was created before this day, and whoever a writer adds was created after it. */
export const SEEDED_BEFORE = "2025-01-01";

/** The username of user number `g`. Numbers 10 and 11, and 20 and 21, of every hundred differ only in case. */
export const USERNAME = `CASE g % 100
  WHEN 0 THEN 'sudo-Ghost-' || g || '@Example.com'
  WHEN 10 THEN 'Sam.' || (g / 100) || '@Example.com'
  WHEN 11 THEN 'SAM.' || (g / 100) || '@example.com'
  WHEN 20 THEN 'Kim.' || (g / 100) || '@Example.com'
  WHEN 21 THEN 'kim.' || (g / 100) || '@example.com'
  WHEN 30 THEN 'Ldap.User.' || g
  ELSE CASE WHEN g % 4 = 1 THEN 'User.' || g || '@Example.com' ELSE 'user.' || g || '@example.com' END
END`;

/** The email of user number `g`: the username, except for those who come from LDAP, who have none. */
export const EMAIL = `CASE WHEN g % 100 <> 30 THEN ${USERNAME} END`;

/** Whether user number `g` is a ghost, which the migration leaves as it is. */
export const GHOST = "g % 100 = 0";

/** Whether user number `g` has a username that another user has in another case. */
export const TWIN = "g % 100 IN (10, 11, 20, 21)";

const REGISTERED = "g % 10 <> 7";

const ACCOUNTS = insertRows(TableName.Users, {
  id: idSql("user", "g"),
  username: USERNAME,
  email: EMAIL,
  authMethods: "CASE WHEN g % 100 = 30 THEN ARRAY['ldap'] ELSE ARRAY['email'] END",
  firstName: `CASE WHEN ${REGISTERED} THEN 'First ' || g END`,
  lastName: `CASE WHEN ${REGISTERED} THEN 'Last ' || g END`,
  isAccepted: REGISTERED,
  isEmailVerified: REGISTERED,
  isGhost: GHOST,
  createdAt: "TIMESTAMPTZ '2023-01-01' + g * INTERVAL '1 second'",
});

/** Fills the slice with `rows` users, of whom about three in ten have capitals in their username. */
export const seed = (url: string, rows: number): Promise<void> => fill(url, [[ACCOUNTS, rows]]);
