import { formatAnswer, formatAskDefectsBlocks, markdownToMrkdwn } from "../src/slack/formatter";
import { formatJqlReply, syncConfluenceCommand, reindexCommand, jqlCommand } from "../src/slack/commands";
import { handleQuery } from "../src/slack/queryHandler";
import { renderTelegramReply } from "../src/telegram/formatter";

const PING = "<!channel> <!here> <@U000000>";
const SHOWN = "&lt;!channel&gt; &lt;!here&gt; &lt;@U000000&gt;";

describe("Slack text from outside pings nobody", () => {
  it("escapes an answer in the block, the fallback and the full text", async () => {
    const p = await handleQuery("q", { query: async () => ({ answer: PING, citations: [] }) });
    expect(p.blocks?.[0]).toMatchObject({ text: { text: SHOWN } });
    expect(p.text).toBe(SHOWN);
    expect(p.fullText).toBe(SHOWN);
  });

  it("links a web or mail address only", () => {
    for (const bad of ["[all](!channel)", "[u](@U000000)", "[g](!subteam^S000)", "[x](#C000)"]) {
      expect(markdownToMrkdwn(bad)).toBe(bad);
    }
    expect(markdownToMrkdwn("[a](https://example.invalid/?x=1&y=2)")).toBe("<https://example.invalid/?x=1&amp;y=2|a>");
    expect(markdownToMrkdwn("[m](mailto:fh)")).toBe("<mailto:fh|m>");
    expect(markdownToMrkdwn("[<!here>](HTTP://example.invalid)")).toBe("<HTTP://example.invalid|&lt;!here&gt;>");
    expect(markdownToMrkdwn("<https://a.invalid/?x=1&y=2> <HTTP://b.invalid>")).toBe(
      "<https://a.invalid/?x=1&amp;y=2> <HTTP://b.invalid>",
    );
    expect(markdownToMrkdwn("<https://<!here>> <https://c.invalid>b> <https://d e>")).toBe(
      "&lt;https://&lt;!here&gt;&gt; <https://c.invalid>b&gt; &lt;https://d e&gt;",
    );
  });

  it("keeps a <address|label> link, and links nothing around it", () => {
    for (const link of ["<https://a.invalid|my label>", "<http://b.invalid|b>", "<mailto:fh>", "<MAILTO:fh|f h>"]) {
      expect(markdownToMrkdwn(`x ${link} y`)).toBe(`x ${link} y`);
    }
    for (const [typed, shown] of [
      ["<https://a.invalid|<!here>>", "&lt;https://a.invalid|&lt;!here&gt;&gt;"],
      ["<https://a.invalid|a> b>", "<https://a.invalid|a> b&gt;"],
      ["<https://a.invalid|a\nb>", "&lt;https://a.invalid|a\nb&gt;"],
      ["<https://|a>", "&lt;https://|a&gt;"],
      ["<https://a.invalid/[t](https://b.invalid)>", "&lt;https://a.invalid/<https://b.invalid|t>&gt;"],
      ["[<https://a.invalid](https://b.invalid)y>", "<https://b.invalid|&lt;https://a.invalid>y&gt;"],
      ["<https://a.invalid[t](https://b.invalid>)", "&lt;https://a.invalid<https://b.invalid&gt;|t>"],
      ["<https://a.invalid|see [t](https://b.invalid)>", "&lt;https://a.invalid|see <https://b.invalid|t>&gt;"],
    ]) {
      expect(markdownToMrkdwn(typed)).toBe(shown);
    }
  });

  it("tells Slack to leave a plain @name alone, in each block", () => {
    const blocks = (s: string) =>
      JSON.stringify([
        ...formatAnswer({ answer: s, citations: [{ num: 1, source: "a" }] }).blocks.slice(0, 1),
        ...formatAnswer({ answer: "a", citations: [{ num: 1, source: s }] }).blocks.slice(2),
        ...formatAnswer({ answer: "a", citations: [{ num: 1, source: "a", ticketState: s }] }).blocks.slice(2),
        ...formatAnswer({ answer: "a", citations: [{ num: 1, source: "a", heading: s }] }).blocks.slice(2),
        ...formatAskDefectsBlocks({ issues: [{ key: "DEMO-1", summary: s }] }).slice(1),
      ]).match(/"verbatim":true/g)?.length ?? 0;
    for (const s of ["@here", "all: @channel", "_@everyone_", "(@team)"]) expect(blocks(s)).toBe(5);
    for (const s of ["no name", "fh" + "@" + "a", "FH" + "@" + "a", "f1" + "@" + "a"]) expect(blocks(s)).toBe(0);
  });

  it("escapes &, < and > once and keeps quote marks, bold and lists", () => {
    expect(markdownToMrkdwn("> **a** & &amp;\n>> q\n- b < c > d")).toBe(
      "> *a* &amp; &amp;amp;\n>> q\n• b &lt; c &gt; d",
    );
  });

  it("cuts no escape in half", () => {
    const answer = (s: string) => formatAnswer({ answer: s });
    const shownIn = (block: unknown) => (block as { text: { text: string } }).text.text;
    const title = "*Related tracked defects:*\n• DEMO-1 — ";
    const cuts: [number, (before: number, rest: string) => string][] = [
      [999, (n, rest) => answer("x".repeat(n) + rest).text],
      [2899, (n, rest) => shownIn(answer("x".repeat(n) + rest).blocks[0])],
      [2899 - title.length, (n, rest) => {
        const [, block] = formatAskDefectsBlocks({ issues: [{ key: "DEMO-1", summary: "x".repeat(n) + rest }] });
        return shownIn(block).replace(title, "");
      }],
    ];
    for (const [room, cut] of cuts) {
      for (const [sign, shown] of [["<", "&lt;"], [">", "&gt;"], ["&", "&amp;"]]) {
        for (let kept = 0; kept <= shown.length; kept++) {
          const before = "x".repeat(room - kept);
          expect(cut(room - kept, sign + "y".repeat(2000))).toBe(before + (kept === shown.length ? shown : "") + "…");
        }
      }
    }
  });

  it("escapes the /jql reply", () => {
    const reply = formatJqlReply({
      jql: 'text ~ "<!here>"',
      issues: [{ key: "DEMO-1", summary: PING }, { key: "<!here>" }],
      warnings: ["<!channel>"],
    });
    expect(reply).not.toContain("<");
    expect(reply).toContain(`• DEMO-1 — ${SHOWN}`);
  });

  it("escapes command results and errors", async () => {
    const boom = async (): Promise<never> => {
      throw new Error("<!here>");
    };
    const ok = async () => "<!here>";
    for (const reply of [
      await syncConfluenceCommand({ syncConfluence: ok }),
      await reindexCommand({ reindex: ok }),
      await syncConfluenceCommand({ syncConfluence: boom }),
      await reindexCommand({ reindex: boom }),
      await jqlCommand({ answerJql: boom }, "q"),
    ]) {
      expect(reply).toContain("&lt;!here&gt;");
      expect(reply).not.toContain("<");
    }
  });

  it("takes a result or a payload with no text", async () => {
    expect(await syncConfluenceCommand({ syncConfluence: async () => {} })).toBe("Confluence sync triggered.");
    expect(await reindexCommand({ reindex: async () => {} })).toBe("Reindex triggered.");
    expect(renderTelegramReply({} as Parameters<typeof renderTelegramReply>[0])).toBe("");
  });

  it("gives Telegram the plain signs", async () => {
    const answer = "a < b & &lt; <!here>";
    const p = await handleQuery("q", { query: async () => ({ answer, citations: [] }) });
    expect(renderTelegramReply(p)).toBe(answer);
  });
});
