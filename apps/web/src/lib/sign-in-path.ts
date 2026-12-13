/** Return only an internal Board or ticket path, without a query string. */
export function signInPath(value: unknown): string {
  if (typeof value !== "string") return "/boards"
  const match = /^\/(boards|tickets)\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,149})$/.exec(value)
  if (!match) return "/boards"
  return (match[1] === "tickets" ? "/tickets/" : "/boards/") + match[2]
}
