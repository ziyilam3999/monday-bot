# The outbox: test reports into a Slack channel

Another program on the same computer hands finished messages to the bot through a folder. The bot posts them to one
channel. [outbox-format.md](outbox-format.md) holds the rules for the folder and its files; the writing program keeps
the same page and the same sample file (`tests/fixtures/outbox-sample.json`).

## Switch it on

1. Make the folder outside any repo: `mkdir -m 700 <folder>`.
2. Invite the bot to the channel. Each member of the channel, guests too, can read the reports.
3. Set both values in the bot's settings and restart it:

```
OUTBOX_DIR=<full path of the folder>
OUTBOX_CHANNEL=<channel id>
```

With neither value the outbox is off. With only one, or a value of another shape, it is off and one log line says so.

## What it does

- It looks into `new` at the start and then each 30 seconds.
- When Slack says no, asks to wait or cannot be reached, the file goes back to `new` and is tried again at the next look.
  After the last two this look ends.
- When the answer to a post is lost, or the bot stopped in the middle of one, the file goes to `unsure`. Look in the
  channel: the message may be there. To post it again, give it a new id and put it into `new`.
- The operator gets an alert (the same ways as the load alert in [telegram.md](telegram.md)) for a file in `unsure` or
  `refused`, for a folder that cannot be used, and once per reason when Slack takes no message.
- A mention of the bot in the thread of such a message gets one fixed line and no search in the documents.
