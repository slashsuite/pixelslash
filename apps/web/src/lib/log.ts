/**
 * The Worker's log: the one place the server writes to the console. A line is for an operator
 * reading `wrangler tail`; it never carries a secret.
 */
export function warn(message: string): void {
  console.warn(message);
}

/** A line about something expected that an operator may still want to see, such as a skipped call. */
export function info(message: string): void {
  console.info(message);
}
