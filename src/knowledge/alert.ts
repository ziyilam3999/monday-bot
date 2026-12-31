import { parseTelegramChatIds } from "../config/env";
import type { TelegramTransport } from "../telegram/transport";

/** How long one send may take before it is logged as failed. */
const SEND_LIMIT_MS = 30_000;

export interface AlertOptions {
  env: NodeJS.ProcessEnv;
  slackSend: (userId: string, text: string) => Promise<unknown>;
  /** Builds the transport of one send. */
  telegram: () => TelegramTransport;
  log?: (msg: string) => void;
}

/**
 * The load alert: a log line, then Telegram and Slack, whichever is set up.
 * Neither send is awaited, so a slow or failed one holds back nothing.
 */
export function buildAlert(opts: AlertOptions): (text: string) => void {
  const { env } = opts;
  const log = opts.log ?? ((msg: string) => console.log(msg));
  // A positive id is a private chat. A group id is negative.
  const chatId = env.TELEGRAM_BOT_TOKEN?.trim()
    ? parseTelegramChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS).find((id) => id > 0)
    : undefined;
  const member = env.ALERT_SLACK_USER_ID?.trim();
  // A member id starts with U or W; a channel id would tell a whole channel.
  const slackUser = member && /^[UW][A-Z0-9]+$/.test(member) ? member : undefined;
  if (member && !slackUser) log("alert: ALERT_SLACK_USER_ID is not a member id, no Slack alert");
  log(`alert: Telegram ${chatId ? "on" : "off"}, Slack ${slackUser ? "on" : "off"}`);

  const attempt = async (way: string, send: () => Promise<unknown>, abort?: () => void): Promise<void> => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error("no reply in 30 seconds"));
        abort?.();
      }, SEND_LIMIT_MS);
      timer.unref();
    });
    try {
      await Promise.race([send(), limit]);
    } catch (err) {
      log(`alert: ${way} send failed: ${(err as Error)?.message}`);
    } finally {
      clearTimeout(timer);
    }
  };

  return (text) => {
    log(`alert: ${text}`);
    if (chatId) {
      let transport: TelegramTransport | undefined;
      void attempt(
        "Telegram",
        async () => (transport = opts.telegram()).sendMessage(chatId, text),
        () => transport?.abortInFlight?.(),
      );
    }
    if (slackUser) void attempt("Slack", () => opts.slackSend(slackUser, text));
  };
}
