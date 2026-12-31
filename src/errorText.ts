/** An error as log text: the message, code and HTTP status. */
export function errorText(err: unknown): string {
  if (typeof err === "string") return err;
  const e = (err ?? {}) as Record<string, unknown>;
  let text = typeof e.message === "string" ? e.message : "unknown error";
  if (typeof e.code === "string" || typeof e.code === "number") text += ` code=${e.code}`;
  const status = e.status ?? e.statusCode;
  if (typeof status === "number") text += ` status=${status}`;
  return text;
}

/** For a crash: the text above and the stack frames. */
export function crashText(err: unknown): string {
  const stack = String((err as { stack?: unknown } | null)?.stack ?? "");
  return [errorText(err), ...stack.split("\n").filter((line) => /^\s+at /.test(line))].join("\n");
}
