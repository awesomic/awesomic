/** POSIX single-quote one argv token: the result is one shell word whatever the value holds. */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
