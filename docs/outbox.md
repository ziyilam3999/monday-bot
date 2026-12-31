# The outbox: test reports into a Slack channel

Another program on the same computer hands finished messages to the bot through a folder. The bot posts them to one
channel. [outbox-format.md](outbox-format.md) holds the rules for the folder and its files; the writing program keeps
the same page and the same sample file (`tests/fixtures/outbox-sample.json`).

## Switch it on

1. Make the folder outside any repo: `mkdir -m 700 <folder>`.
2. Invite the bot to the channel. Each member of the channel, guests too, can read the reports.
3. Set `OUTBOX_DIR=<full path of the folder>` and `OUTBOX_CHANNEL=<channel id>` in the bot's settings. Restart the bot.

With neither value the outbox is off. With only one, or a value of another shape, it is off and one log line says so.

## What it does

- It looks into `new` at the start and then each 30 seconds. A damaged slip or a stray file (no dot name) in `sent` at the start keeps it off.
- When Slack says no, names a time to wait, its address is not found or the connection is refused, the file goes back to
  `new` for the next look. After a no this look goes on; after the others it ends.
- When the answer is lost or unclear (such as `internal_error`), after another network fault, or when the bot stopped midway, the file goes to `unsure`.
  Look in the channel: the message may be there. To post it again, put it into `new` with a new id, in the name and the field.
- A file that breaks a rule of [outbox-format.md](outbox-format.md) goes to `refused` and is not posted.
- The operator gets an alert, the same ways as the load alert in [telegram.md](telegram.md): for a file that goes to
  `unsure` or `refused`, and once per reason, until a post goes through, for trouble with Slack, a file or a folder.
- While the outbox is on, a mention of the bot in the thread of a message that has a slip gets one fixed line and no search.
