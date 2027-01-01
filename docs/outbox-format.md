# The outbox: one message per file

A program on this computer writes a message into a folder. The bot sends it and leaves a slip.

- **Folder:** owner-only (mode 700), with the subfolders `new`, `sending`, `sent`, `unsure` and `refused`.
- **File name:** `<id>.json`. An id has 1 to 80 characters of `a-z`, `0-9` and `-`, the first one no `-`. Files are taken in name order.
- **Writing:** the writer makes a temp file in `new` whose name starts with a dot, then renames it. It uses no id that one of the five subfolders already holds.
- **File:** a JSON object in UTF-8, at most 4096 bytes, with these six fields and no other: `v` (the number 1), `id` (as in the file name), `text`, `thread`, `also_channel`, `to`.
- **`text`:** not blank, without `<`, `>`, `&` and `@`, and without a control character other than the line feed.
- **`thread`:** `null`, or the id of an earlier message that is no reply itself: this one goes into its thread. `also_channel` is `true` to show a reply in the channel too, and `false` when `thread` is `null`.
- **`to`:** `team` is for the channel. `owner` is for the one who runs the bot, alone: no channel, no copy, and `thread` is `null`. A file without it, or with another word, is refused.
- **Order in a thread:** a reply waits while the earlier message is in `new` or `sending`. When that one has no slip and does not wait, or went to another channel, the reply is posted in the channel on its own.
- **Slip:** `sent/<id>.json` holds the six fields and `channel`, `ts` (the message number) and `at` (UTC). With `to` as `owner`, `channel` is `owner` and `ts` is empty.
- **`unsure`:** it is not known whether the message arrived. It is not posted again. **`refused`:** the file breaks a rule of this page. It is not posted.
