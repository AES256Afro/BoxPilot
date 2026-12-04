/**
 * How long a BoxPilot password is (M62): at least `min` characters, at most `max`. Every form that
 * takes one reads this. Mirrors `passwordRule` in server/security.mjs; server/security.test.mjs
 * fails if the two disagree.
 */
export const passwordRule = { min: 12, max: 256 } as const;

/** A password that cannot be BoxPilot's: too short to have been accepted when it was set. */
export const tooShort = (password: string) => password.length < passwordRule.min;
