/**
 * `a***@domain`, or `***` when the input is not an address. Log lines and
 * delivery records carry email recipients only in this form.
 */
export function maskEmail(address: string): string {
  const at = address.lastIndexOf('@');
  if (at < 1 || at === address.length - 1) return '***';
  return `${address[0]}***${address.slice(at)}`;
}
