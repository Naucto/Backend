/**
 * An address as accounts hold it. Phones capitalise the first letter of a field, and no mailbox in
 * use tells `Ada@` from `ada@`.
 */
export function normalizeEmail(address: string): string {
  return address.trim().toLowerCase();
}
