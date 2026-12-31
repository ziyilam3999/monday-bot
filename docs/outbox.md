# The outbox: test reports into a Slack channel

Another program on the same computer hands finished messages to the bot through a folder. The bot posts them to one
channel. [outbox-format.md](outbox-format.md) holds the rules for the folder and its files; the writing program keeps
the same page and the same sample file (`tests/fixtures/outbox-sample.json`).

## Switch it on

1. Make the folder outside any repo: `mkdir -m 700 <folder>`.
2. Invite the bot to the channel. Each member of the channel, guests too, can read the reports.
3. Set `OUTBOX_DIR=<full path of the folder>` and `OUTBOX_CHANNEL=<channel id>` in the bot's settings. Restart the bot.

With neither value the outbox is off. With only one, or a value of another shape, it is off and one log line says so.

To send a copy of each message to a Telegram chat too, set `OUTBOX_TELEGRAM_CHAT_ID` to one of the ids in
`TELEGRAM_ALLOWED_CHAT_IDS` (a group has a negative id; each member of it can read the reports). With another id there is
no copy and one log line says so. A message posted without the setting is not copied later. The load alert keeps its own
private chat.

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
- **Copy to Telegram:** the same text, sent at the end of the look in which its file was first tried, also when Slack did not
  take it. A copy gets one try of at most 30 seconds. When the address of Telegram is not found or the connection is
  refused, it waits for the next look with the copies behind it; after 5 copies in a look the others wait too.
- After another failure a copy is not sent again. The operator gets one alert for it, which a stop of the bot can cut.
- `copied/<id>.json` holds the state: `waiting`, `sent`, `failed` or `trying` (also left by a stop in the middle, with no
  alert: the copy may be there). A damaged one at the start keeps the outbox off. While `copied` cannot be written, no message is posted.
- While the outbox is on, a Telegram reply to the copy, or to the fixed line, gets that line and no search.
