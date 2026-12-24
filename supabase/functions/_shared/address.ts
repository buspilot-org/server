// Addresses at `.invalid` never receive mail (RFC 6761): bus screens and
// drivers without an email address (server#393) have made-up ones there. No
// function sends mail to one, and nobody is added by one.

export function isMadeUpAddress(email: string): boolean {
  return /[.@]invalid\.*$/i.test(email.trim());
}
