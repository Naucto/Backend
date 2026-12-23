import { SignInProvider } from '@prisma/client';

export const SIGN_IN_METHODS = ['password', ...Object.values(SignInProvider)] as const;

export type SignInMethod = (typeof SIGN_IN_METHODS)[number];

/** What `signInMethodsOf` reads of an account. */
export const SIGN_IN_METHODS_SELECT = {
  password: true,
  linkedAccounts: { select: { provider: true } },
} as const;

export interface AccountMethods {
  password: string | null;
  linkedAccounts: { provider: SignInProvider }[];
}

/** The providers an account could be made with before links to them were recorded. */
const UNRECORDED: readonly SignInMethod[] = ['google', 'github'];

/**
 * What an account can sign in with, so what its owner can prove themselves with. `linking` is the
 * provider of an outside account that waits to be linked, which is no way in yet.
 */
export function signInMethodsOf(account: AccountMethods, linking?: SignInProvider): SignInMethod[] {
  const recorded = SIGN_IN_METHODS.filter((method) =>
    method === 'password'
      ? account.password !== null
      : account.linkedAccounts.some(({ provider }) => provider === method),
  );
  // An account with neither has not signed in since links are recorded: which one it uses is not
  // known, and its next sign-in writes it.
  return recorded.length > 0 ? recorded : UNRECORDED.filter((method) => method !== linking);
}
