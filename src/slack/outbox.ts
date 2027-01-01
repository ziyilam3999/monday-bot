import * as fs from "node:fs";
import * as path from "node:path";
import { webApi } from "@slack/bolt";
import { parseTelegramChatIds } from "../config/env";
import { errorText } from "../errorText";
import { type Alert, withoutTicks } from "../knowledge/alert";
import type { TelegramTransport } from "../telegram/transport";

/** The folder and file rules are in docs/outbox-format.md. */
const FOLDERS = ["new", "sending", "sent", "unsure", "refused"] as const;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const TICK_MS = 30_000;
/** Telegram takes at most 20 messages a minute in a group. */
const COPIES_PER_LOOK = 5;
const NOT_REACHED = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]; // from before a connection stood

export type OutboxPost = { channel: string; text: string; thread_ts?: string; reply_broadcast?: boolean };

/** One post. It must not repeat itself: an answer can get lost behind a post that arrived. */
export type OutboxPoster = (msg: OutboxPost) => Promise<{ ts?: string }>;

export interface OutboxOptions {
  dir: string;
  channel: string;
  post: OutboxPoster;
  alert: Alert; // tells the operator
  /** Sends a copy and gives its place. Left out: no copies. */
  copy?: (text: string) => Promise<{ chat: number; message_id?: number }>;
}

type Message = { text: string; thread: string | null; also_channel: boolean; to: "team" | "owner" };
type Copy = { text: string; copy: "waiting" | "trying" | "sent" | "failed"; chat?: number; message_id?: number };

function parseMessage(file: string, id: string): Message {
  const st = fs.lstatSync(file);
  if (!ID.test(id) || !st.isFile() || st.size > 4096) throw new Error("name, kind or size");
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
  const m = JSON.parse(raw);
  // Of a field that is there twice JSON.parse takes the last one.
  const names = (raw.match(/"(?:[^"\\]|\\.)*"(?:\s*:)?/g) ?? []).filter((s) => s.endsWith(":"));
  const ok =
    names.length === 6 &&
    Object.keys(m).sort().join() === "also_channel,id,text,thread,to,v" &&
    m.v === 1 &&
    m.id === id &&
    m.text.trim() !== "" &&
    !/[<>&@]|(?!\n)\p{Cc}/u.test(m.text) &&
    (m.thread === null || (typeof m.thread === "string" && ID.test(m.thread) && m.thread !== id)) &&
    typeof m.also_channel === "boolean" &&
    !(m.also_channel && m.thread === null) &&
    (m.to === "team" || (m.to === "owner" && m.thread === null));
  if (!ok) throw new Error("fields");
  return m;
}

/** Posts the files of the outbox folder to one channel, or tells the operator alone. A message that may have arrived is not posted again. */
export class Outbox {
  private readonly slips = new Map<string, { channel: string; ts: string; thread?: string | null }>();
  private readonly copies = new Map<string, Copy>();
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;
  private readonly told = new Set<string>();

  constructor(private readonly opts: OutboxOptions) {}

  private at(folder: (typeof FOLDERS)[number] | "copied", name = ""): string {
    return path.join(this.opts.dir, folder, name);
  }

  /** Checks the folder, makes its subfolders and sorts what an earlier run left. False: not usable, the operator is told. */
  prepare(): boolean {
    const off = (why: string) => (this.opts.alert(`outbox: off, ${why}`), false);
    try {
      const st = fs.lstatSync(this.opts.dir);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0) return off("it is not a folder with mode 700");
      for (const f of FOLDERS) fs.mkdirSync(this.at(f), { recursive: true, mode: 0o700 });
      if (this.opts.copy) fs.mkdirSync(this.at("copied"), { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(this.at("sent")).filter((n) => !n.startsWith("."))) {
        const { channel, ts, thread } = JSON.parse(fs.readFileSync(this.at("sent", name), "utf8"));
        if (!name.endsWith(".json") || typeof channel !== "string" || typeof ts !== "string") return off("a slip is damaged");
        this.slips.set(name.slice(0, -5), { channel, ts, thread });
      }
      const copied = fs.existsSync(this.at("copied")) ? fs.readdirSync(this.at("copied")) : [];
      for (const name of copied.filter((n) => !n.startsWith("."))) {
        const c = JSON.parse(fs.readFileSync(this.at("copied", name), "utf8"));
        const known = ["waiting", "trying", "sent", "failed"].includes(c.copy) && c.text && typeof c.text === "string";
        if (!name.endsWith(".json") || !known) return off("a slip is damaged");
        this.copies.set(name.slice(0, -5), c);
      }
      // Left by a stop in the middle of a send, or by a move that failed after it.
      for (const name of fs.readdirSync(this.at("sending"))) {
        if (this.slips.has(name.slice(0, -5))) fs.unlinkSync(this.at("sending", name));
        else this.unsure(name);
      }
    } catch (err) {
      return off((err as NodeJS.ErrnoException).code ?? "a slip is damaged");
    }
    return true;
  }

  start(): void {
    if (!this.prepare()) return;
    console.log(`outbox: on, copy to Telegram ${this.opts.copy ? "on" : "off"}`);
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    void this.tick();
  }

  /** Takes no further file and waits for the message under way. */
  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  /** Is this thread one that a post of the outbox in the channel began? */
  owns(channel: string, threadTs: string): boolean {
    return [...this.slips.values()].some((s) => s.channel === channel && s.ts === threadTs);
  }

  /** Is this Telegram message a copy that is noted as sent? */
  ownsCopy(chat: number, messageId: number): boolean {
    return [...this.copies.values()].some((c) => c.chat === chat && c.message_id === messageId);
  }

  /** One look into the folder new. A call during a look gets that look. */
  tick(): Promise<void> {
    this.running ??= this.takeAll().then(() => this.sendCopies()).catch(this.broken).finally(() => (this.running = undefined));
    return this.running;
  }

  private async takeAll(): Promise<void> {
    for (const name of fs.readdirSync(this.at("new")).sort()) {
      if (this.stopped || (!name.startsWith(".") && (await this.take(name).catch(this.broken)))) return;
    }
  }

  /** True when this look must end: Slack names a time to wait, its address is not found or the connection is refused. */
  private async take(name: string): Promise<boolean | void> {
    const id = name.endsWith(".json") ? name.slice(0, -5) : "";
    let msg: Message;
    try {
      msg = parseMessage(this.at("new", name), id);
      const used = FOLDERS.slice(1).some((f) => fs.existsSync(this.at(f, name)));
      if (used || this.slips.get(msg.thread ?? "")?.thread) throw new Error("used id, or a reply to a reply");
    } catch {
      fs.renameSync(this.at("new", name), this.at("refused", name));
      this.opts.alert("outbox: a file broke the rules and was not posted, see the folder refused");
      return;
    }
    if (msg.to !== "team") return this.tell(name, msg);
    if (msg.thread && FOLDERS.slice(0, 2).some((f) => fs.existsSync(this.at(f, `${msg.thread}.json`)))) return;
    const [parent, channel] = [this.slips.get(msg.thread ?? ""), this.opts.channel];
    const reply = parent?.channel === channel ? { thread_ts: parent.ts, reply_broadcast: msg.also_channel } : {};
    if (this.opts.copy) for (const f of FOLDERS.slice(0, 2)) fs.accessSync(this.at(f), fs.constants.W_OK); // else it is not tried
    if (this.opts.copy && !this.copies.has(id)) this.note(id, { text: msg.text, copy: "waiting" });
    fs.renameSync(this.at("new", name), this.at("sending", name));
    try {
      const { ts } = await this.opts.post({ channel, text: msg.text, ...reply });
      if (!ts) throw new Error("no message number");
      this.slips.set(id, { channel, ts, thread: msg.thread });
      this.slip(name, { ...msg, channel, ts });
      this.told.clear();
    } catch (err) {
      const why = notPosted(err);
      if (!why) return this.unsure(name);
      fs.renameSync(this.at("sending", name), this.at("new", name));
      this.failed(`outbox: Slack did not take a message (${why}), it is tried again`);
      return (err as { code?: string }).code !== "slack_webapi_platform_error";
    }
  }

  private slip(name: string, data: object): void {
    fs.writeFileSync(this.at("sent", `.${name}`), JSON.stringify({ ...data, at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(this.at("sent", `.${name}`), this.at("sent", name));
    fs.unlinkSync(this.at("sending", name));
  }

  /** For the operator alone: the ways of the alerts, no channel and no copy. */
  private async tell(name: string, msg: Message): Promise<void> {
    fs.renameSync(this.at("new", name), this.at("sending", name));
    try {
      if (!(await new Promise<boolean>((done) => this.opts.alert(msg.text, done)))) throw new Error("no way took it");
      this.slip(name, { ...msg, channel: "owner", ts: "" });
    } catch {
      this.unsure(name);
    }
  }

  private note(id: string, copy: Copy): void {
    fs.writeFileSync(this.at("copied", `.${id}`), JSON.stringify(copy), { mode: 0o600 });
    fs.renameSync(this.at("copied", `.${id}`), this.at("copied", `${id}.json`));
    this.copies.set(id, copy);
  }

  /** Tries up to COPIES_PER_LOOK waiting copies, each noted before its try. A code of NOT_REACHED ends this; that copy waits. */
  private async sendCopies(): Promise<void> {
    const { copy } = this.opts;
    const waiting = [...this.copies].filter(([, c]) => c.copy === "waiting").slice(0, COPIES_PER_LOOK);
    for (const [id, c] of waiting) {
      if (!copy || this.stopped) return;
      this.note(id, { ...c, copy: "trying" });
      const sent = (place: object) => this.note(id, { ...c, ...place, copy: "sent" });
      const err = await copy(c.text).then(sent, (e: Error & { code?: string }) => e);
      if (!err) continue;
      const again = NOT_REACHED.includes(err.code ?? "");
      this.note(id, { ...c, copy: again ? "waiting" : "failed" });
      if (again) return;
      this.opts.alert(`outbox: a copy to Telegram may not have arrived (${err.message}) and is not sent again`);
    }
  }

  private unsure(name: string): void {
    fs.renameSync(this.at("sending", name), this.at("unsure", name));
    this.opts.alert("outbox: a message may not have arrived and is not posted again, see the folder unsure");
  }

  /** The code only: the message of a file error holds the path. */
  private readonly broken = (err: { code?: string }) => this.failed(`outbox: a file cannot be moved or read (${err.code})`);

  /** One alert per reason until a post goes through. */
  private failed(text: string): void {
    if (!this.told.has(text)) this.opts.alert(text);
    this.told.add(text);
  }
}

/** The reason when it is known that Slack posted nothing, else undefined. The slack_ codes are those of @slack/web-api. */
function notPosted(err: unknown): string | undefined {
  const e = err as { code?: string; data?: { error?: string }; original?: { code?: string } };
  const no = e.data?.error ?? "";
  // After these two, or an answer that is no error word (one cut short), the post may be there.
  if (e.code === "slack_webapi_platform_error") return /^(?!(fatal|internal)_error$)\w+$/.test(no) ? no : undefined;
  if (e.code === "slack_webapi_rate_limited_error") return "too many requests";
  return NOT_REACHED.find((code) => code === e.original?.code);
}

/** A client of its own: the default one repeats a post whose answer got lost. */
export function slackPoster(token: string, slackApiUrl?: string): OutboxPoster {
  const client = new webApi.WebClient(token, {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
    timeout: 30_000,
    ...(slackApiUrl ? { slackApiUrl } : {}),
  });
  return (msg) => client.chat.postMessage({ ...msg, unfurl_links: false } as webApi.ChatPostMessageArguments);
}

/** Sends to the chat OUTBOX_TELEGRAM_CHAT_ID, a person or a group (negative); undefined unless it is an allowed chat and a bot token is set. */
export function telegramCopy(env: NodeJS.ProcessEnv, telegram: () => TelegramTransport): OutboxOptions["copy"] {
  const wanted = env.OUTBOX_TELEGRAM_CHAT_ID?.trim();
  if (!wanted) return undefined;
  const chat = parseTelegramChatIds(env.TELEGRAM_ALLOWED_CHAT_IDS).find((id) => String(id) === wanted);
  if (!chat || !env.TELEGRAM_BOT_TOKEN?.trim()) {
    console.log("outbox: no copy to Telegram, OUTBOX_TELEGRAM_CHAT_ID is not an allowed chat or no Telegram bot is set up");
    return undefined;
  }
  return async (text) => {
    const transport = telegram();
    const timer = setTimeout(() => transport.abortInFlight?.(), 30_000);
    const sent = await transport.sendMessage(chat, withoutTicks(text)).finally(() => clearTimeout(timer));
    return { chat, message_id: (sent as { message_id?: number } | undefined)?.message_id };
  };
}

/** The outbox of the settings OUTBOX_DIR and OUTBOX_CHANNEL; undefined (off) unless both are good. */
export function buildOutbox(opts: {
  env: NodeJS.ProcessEnv;
  post: OutboxPoster;
  alert: Alert;
  copy?: OutboxOptions["copy"];
}): Outbox | undefined {
  const dir = opts.env.OUTBOX_DIR?.trim();
  const channel = opts.env.OUTBOX_CHANNEL?.trim();
  if (!dir && !channel) return undefined;
  if (!dir || !path.isAbsolute(dir) || !channel || !/^[CG][A-Z0-9]+$/.test(channel)) {
    console.log("outbox: off, OUTBOX_DIR must be a full path and OUTBOX_CHANNEL a channel id");
    return undefined;
  }
  // An alert that throws would end the bot, in a look or at the start.
  const alert: Alert = (text, done) => {
    try {
      opts.alert(text, done);
    } catch (err) {
      console.log(`outbox: an alert failed: ${errorText(err)}`);
      done?.(false);
    }
  };
  return new Outbox({ dir, channel, post: opts.post, alert, copy: opts.copy });
}
