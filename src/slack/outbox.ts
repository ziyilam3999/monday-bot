import * as fs from "node:fs";
import * as path from "node:path";

/** The folder and file rules are in docs/outbox-format.md. */
const FOLDERS = ["new", "sending", "sent", "unsure", "refused"] as const;
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const NOT_REACHED = ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]; // from before a connection stood

export type OutboxPost = { channel: string; text: string; thread_ts?: string; reply_broadcast?: boolean };

/** One post. It must not repeat itself: an answer can get lost behind a post that arrived. */
export type OutboxPoster = (msg: OutboxPost) => Promise<{ ts?: string }>;

export interface OutboxOptions {
  dir: string;
  channel: string;
  post: OutboxPoster;
  alert: (text: string) => void; // tells the operator
}

function parseMessage(file: string, id: string): { text: string; thread: string | null; also_channel: boolean } {
  const st = fs.lstatSync(file);
  if (!ID.test(id) || !st.isFile() || st.size > 4096) throw new Error("name, kind or size");
  const m = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file)));
  const ok =
    Object.keys(m).sort().join() === "also_channel,id,text,thread,v" &&
    m.v === 1 &&
    m.id === id &&
    m.text.trim() !== "" &&
    !/[<>&@]|(?!\n)\p{Cc}/u.test(m.text) &&
    (m.thread === null || (typeof m.thread === "string" && ID.test(m.thread) && m.thread !== id)) &&
    typeof m.also_channel === "boolean" &&
    !(m.also_channel && m.thread === null);
  if (!ok) throw new Error("fields");
  return m;
}

/** Posts the files of the outbox folder to one channel. A message that may have arrived is not posted again. */
export class Outbox {
  private readonly slips = new Map<string, { channel: string; ts: string; thread?: string | null }>();
  private running?: Promise<void>;
  private readonly told = new Set<string>();

  constructor(private readonly opts: OutboxOptions) {}

  private at(folder: (typeof FOLDERS)[number], name = ""): string {
    return path.join(this.opts.dir, folder, name);
  }

  /** Checks the folder, makes its subfolders and sorts what an earlier run left. False: not usable, the operator is told. */
  prepare(): boolean {
    const off = (why: string) => (this.opts.alert(`outbox: off, ${why}`), false);
    try {
      const st = fs.lstatSync(this.opts.dir);
      if (!st.isDirectory() || (st.mode & 0o077) !== 0) return off("it is not a folder with mode 700");
      for (const f of FOLDERS) fs.mkdirSync(this.at(f), { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(this.at("sent")).filter((n) => !n.startsWith("."))) {
        const { channel, ts, thread } = JSON.parse(fs.readFileSync(this.at("sent", name), "utf8"));
        if (typeof channel !== "string" || typeof ts !== "string") return off("a slip is damaged");
        this.slips.set(name.slice(0, -5), { channel, ts, thread });
      }
      // Left by a stop in the middle of a post, or by a move that failed after it.
      for (const name of fs.readdirSync(this.at("sending"))) {
        if (this.slips.has(name.slice(0, -5))) fs.unlinkSync(this.at("sending", name));
        else this.unsure(name);
      }
    } catch (err) {
      return off((err as NodeJS.ErrnoException).code ?? "a slip is damaged");
    }
    return true;
  }

  /** One look into the folder new. A call during a look gets that look. */
  tick(): Promise<void> {
    this.running ??= this.takeAll().catch(this.broken).finally(() => (this.running = undefined));
    return this.running;
  }

  private async takeAll(): Promise<void> {
    for (const name of fs.readdirSync(this.at("new")).sort()) {
      if (!name.startsWith(".")) await this.take(name).catch(this.broken);
    }
  }

  private async take(name: string): Promise<void> {
    const id = name.endsWith(".json") ? name.slice(0, -5) : "";
    let msg: ReturnType<typeof parseMessage>;
    try {
      msg = parseMessage(this.at("new", name), id);
      const used = FOLDERS.slice(1).some((f) => fs.existsSync(this.at(f, name)));
      if (used || this.slips.get(msg.thread ?? "")?.thread) throw new Error("used id, or a reply to a reply");
    } catch {
      fs.renameSync(this.at("new", name), this.at("refused", name));
      this.opts.alert("outbox: a file broke the rules and was not posted, see the folder refused");
      return;
    }
    if (msg.thread && FOLDERS.slice(0, 2).some((f) => fs.existsSync(this.at(f, `${msg.thread}.json`)))) return;
    const [parent, channel] = [this.slips.get(msg.thread ?? ""), this.opts.channel];
    const reply = parent?.channel === channel ? { thread_ts: parent.ts, reply_broadcast: msg.also_channel } : {};
    fs.renameSync(this.at("new", name), this.at("sending", name));
    try {
      const { ts } = await this.opts.post({ channel, text: msg.text, ...reply });
      if (!ts) throw new Error("no message number");
      this.slips.set(id, { channel, ts, thread: msg.thread });
      const slip = JSON.stringify({ ...msg, channel, ts, at: new Date().toISOString() });
      fs.writeFileSync(this.at("sent", `.${name}`), slip, { mode: 0o600 });
      fs.renameSync(this.at("sent", `.${name}`), this.at("sent", name));
      fs.unlinkSync(this.at("sending", name));
      this.told.clear();
    } catch (err) {
      const why = notPosted(err);
      if (!why) return this.unsure(name);
      fs.renameSync(this.at("sending", name), this.at("new", name));
      this.failed(`outbox: Slack did not take a message (${why}), it is tried again`);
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
