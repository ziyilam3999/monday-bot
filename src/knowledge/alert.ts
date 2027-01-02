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

/** `done` hears, when the sends have ended or run out of time, whether one is known to have gone out. */
export type Alert = (text: string, done?: (sent: boolean) => void) => void;

// A code span (kept), or a pair of asterisks on one line that reads as bold; inside, one after a slash or between spaces is text.
const CODE_OR_BOLD = /(```[\s\S]*?```|`[^`\n]*`)|(?<![\p{L}\p{N}*/])\*(?!\s)((?:`[^`\n]*`|[^*`\n]|(?<=\/)\*|(?<= )\*(?= ))+)(?<![\s/])\*(?![\p{L}\p{N}*/])/gu;

/** For Telegram, which shows plain text: no bold marks and no backtick signs, unless the text has nothing else to show. */
export function withoutTicks(text: string): string {
  const plain = text.replace(CODE_OR_BOLD, (_, code, bold) => code ?? bold).replaceAll("`", "");
  return plain.trim() ? plain : text;
}

/**
 * The load alert: a log line, then Telegram and Slack, whichever is set up.
 * The call waits for neither send, so a slow or failed one holds back nothing but a caller that waits for `done`.
 */
export function buildAlert(opts: AlertOptions): Alert {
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

  const attempt = async (way: string, send: () => Promise<unknown>, abort?: () => void): Promise<boolean> => {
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
      return true;
    } catch (err) {
      log(`alert: ${way} send failed: ${(err as Error)?.message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  return (text, done) => {
    log(`alert: ${text}`);
    const sends: Array<Promise<boolean>> = [];
    if (chatId) {
      let transport: TelegramTransport | undefined;
      const send = async () => (transport = opts.telegram()).sendMessage(chatId, withoutTicks(text));
      sends.push(attempt("Telegram", send, () => transport?.abortInFlight?.()));
    }
    if (slackUser) sends.push(attempt("Slack", () => opts.slackSend(slackUser, text)));
    void Promise.all(sends).then((sent) => done?.(sent.includes(true)));
  };
}
