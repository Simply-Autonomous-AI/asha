# asha Privacy Policy

Effective [EFFECTIVE DATE].

This policy explains what happens to data when you use asha, the Autonomous Simple Harness for Agents, and what
SimplyAutonomous.AI, LLC ("the Company", "we", "us") receives. It covers asha and this repository, not any website. If
you turn on Cloud Connect, what the Company does with what asha sends it is covered by the SimplyAutonomous.AI Privacy
Policy at https://simplyautonomous.ai/privacy.

## In short

All the data asha uses stays on your machine, unless a tool call sends it somewhere. asha has no analytics or crash
reporting. Unless you turn on Cloud Connect, it has no usage tracking, measures its own load only in its memory, and
sends nothing to the Company. Cloud Connect is off until you run `asha --login`; when it is on, asha sends the Company a
short status report about once an hour and keeps a listening connection that carries no content. While a signed-in
browser has the server's page open, asha sends it the server's load figures, and to the owner's own page while memory is low the short names of up to five programs using the most memory, and, if you agreed when you bound the
server, your conversations, encrypted between that browser and your server; the Company's systems deliver them and keep
none. If you also agree to file storage, asha uploads the files your agents return in those conversations to the Company
over HTTPS, where they are stored readable for 7 days (below). The Company does not yet offer remote inference: when it
does, if you pair another computer with your server (`asha --connector pair` on that computer, which sends no status
report and keeps no listening connection) and turn remote inference on at the server, the requests that computer's
programs send to your server's models, and the answers, will pass through the Company's systems encrypted between that
computer and your server, and the Company will keep none of them (below).

## What stays on your machine

asha runs on your own computer: its daemon, its agents (in containers on your machine) and the models (served on
your machine). The messages you send, what agents write, their memory, the files you give them, the logs and traces,
the secrets you enter and the downloaded models are all kept on your machine, under `~/.simplyautonomous/harness`
unless you set another folder. You can remove saved state with `asha --reset-state`, or delete that folder.
Every agent container is given this server's time zone name (for example `America/Chicago`), so that the dates and
times agents state are the server's local ones; Chat's prompt carries it with the date and time of each request, so a
model can state it in a reply, including to a person you share the server with (below).
A team of agents can keep notes there, kept by asha itself, not by the agents: facts it learned on your server (such
as which model missed which kind of request), shared by that team with every user of your server, so they shape how it serves each of them, and written only
as short `name=value` tokens, which the team's own code fills from what it measured, never from the words of
anyone's request (the Image Generation team writes, after each picture is looked at, the id of the model that drew
it, whether it placed things where they were asked to go and made the rest as asked, and the picture's name, such as
`b3`, with the channel and conversation it was drawn in); and each user's preferences, kept for that user
on that channel alone. asha never sends the notes themselves off your machine, and a team that keeps them cannot
include an agent that can send data to a cloud service; what an agent then writes in a reply is a message like any
other (below). `asha --notes team=<team>` shows them; `asha --reset-state notes=<team>`
removes a team's notes, and `asha --reset-state channel=<channel> user=<id>` erases that user's notes with their
other saved data.
If you turn on Cloud Connect's file storage, copies of the files agents return in conversations relayed to the
website also leave it (below); the originals stay, and asha keeps a record of each such file (its name, type, size,
checksum, channel, conversation, user, date and outcome, the newest 10,000) in `cloud/artifact-records.json`, readable
only by the daemon's own account.
On a computer you pair with your server (below), the connector keeps its own file, `connector/connector.json`, and its
own log, `connector/connector.log`, under that computer's asha folder (the same default); the file is private to your
user account (mode 0600 in a 0700 folder) and holds the cloud's address, the connector's id, the paired server's id,
name and public key, the connector's private key, its token and when it expires, and a hash of the local key, never
the local key itself.

## When data leaves your machine

Data leaves your machine only in these cases. Only the Cloud Connect items, the last ones, send anything to the
Company, and only if you turn them on:

- **Tool calls.** When an agent calls a tool, or uses a module, that connects to an outside service — for example a
  model hosted by a cloud provider or a web search — the data in that call goes to that service, using the account
  and credentials you set up. You choose which tools and modules a recipe allows. What that service does with the
  data is set by its own terms and privacy policy.
- **Agent images, tools and modules you add.** An agent image, tool, module or plugin that you write, change or get
  from anyone other than the Company may send data wherever its maker set it to. The Company is not responsible for
  what such additions do with your data.
- **Model downloads.** When asha needs a model it does not have, it downloads it from Hugging Face (huggingface.co),
  which sees that request as any website would. No account or token is sent.
- **Installing software.** Setting asha up downloads the tools and images it runs on — for example from Homebrew,
  from colima's sources and from Docker Hub — and each of those sees the request.
- **Using GitHub.** Cloning this repository, or opening issues or pull requests on it, is governed by GitHub's own
  privacy statement. Issues, pull requests and comments are public.
- **Cloud Connect, if you turn it on.** asha makes no request to the Company until you run `asha --login` and approve
  the binding from the email sent to your SimplyAutonomous.AI account's address, or run `asha --connector pair`
  (below). Binding sends the machine's public key
  (its private key stays on your machine), the machine's network name (which may include a person's name, and which you
  can change on the website), its platform and its asha version. From then on, when asha starts and about once an hour
  (every four hours when it is not in use), it sends its asha version and build, how long it has been running, its
  platform, its connection state, whether it was used in the last 24 hours and whether sharing is on. A server bound
  by an `asha --login` that printed the hardware notice also sends, with each of these, a description of the machine:
  its model, chip, CPU and GPU core counts, total memory, the size of the disk asha runs from and its macOS version;
  the Company keeps it on that server's record, shows it only to the account it is bound to, and removes it when the
  server is unbound. Its serial number, hardware identifiers, user names and network addresses are never kept or
  sent. A server bound before the notice existed sends none until its owner has seen the notice and agreed, which
  `asha --login` asks once and `asha --cloud hardware on` asks at any time. A binding and a
  check-in never send a prompt, a message, conversation content, a file or a file name, a model name, a channel name,
  a path or a user name; the live sessions below can carry some of these, only as they say, and file storage below
  uploads returned files with their names and channel names. `asha --cloud hardware off`, `asha --logout`, or
  unbinding the machine on the website, turns it off. What the Company keeps, why and for how long is in the
  SimplyAutonomous.AI Privacy Policy.
- **Live sessions and load figures.** Where the Company offers them, a bound server keeps one listening connection to
  the Company, which carries no content, so that its account's signed-in browser can open a session with it; `asha
  --cloud live off` turns it off. asha measures its computer's load every 15 seconds while it runs and keeps the last 15
  minutes in its memory, never on disk. While a session is open, and only then, it sends that browser the load: CPU
  load, memory used and total, free disk, the number of running agents and the models in use, each by its catalogue id,
  starting with the measurements it already holds; up to four model servers of other programs on the same computer
  (another asha, llama.cpp, Ollama or MLX), each by that kind of program, its memory and, only where asha's own
  catalogue names its model, that model's name or the asha pack's id, read from the computer's process list and nothing
  of the program's memory or files; and, where you agreed to the text that names them, its CPU core count, CPU use and
  GPU use; never a channel name, a message, a prompt, a file name, a path, a user name or an agent's name. While the
  memory is low, the owner's own session also receives the short names of up to five programs using the most memory,
  with the memory each uses, never an argument, a file name, a path or a user name; a person the server is shared with
  never receives them. A server whose owner agreed to an earlier text keeps to that text. We never see a sample and
  store none. A server whose owner agreed to an earlier text keeps to that text: it sends only measurements taken after
  the session opened, and no program names. It is on when you agree at `asha --login`'s last question, or give the word
  `agree`; `asha --cloud telemetry off` turns it off. The Company counts how many live messages each server, each account's servers and each account's
  browser sessions send in a day, a number and nothing of their content, with how many times a server connected that day
  and an empty marker, named by a hash, for each session connected; its storage deletes them within about two days after
  the 14th day since each was last written, and it pauses live sessions until the next 00:00 UTC when a day's limit is
  reached. When a limit is applied, the Company writes a line to its server logs, at most one a minute for each server,
  account or browser session at its limit, holding the limit, the count, how many requests it refused since the last
  line, and hashes of the account and the server; it is kept with those logs, no longer than 30 days. A server bound
  before these were offered opens its listening connection once asha is updated, and keeps the load figures off until
  you run `asha --cloud telemetry on`.
- **Live channels, if you agree when you bind.** Where the Company offers it, `asha --login` shows what the account's
  signed-in browser will be able to read and write and asks you to agree. If you do, while that browser has the
  server's page open, asha sends it what the local portal shows of a channel: the agents on it, every message, each
  model's reply and its thinking as they are written, and each tool call with its name, a summary and its arguments;
  and it takes back a message to an agent, an answer to an agent's question, or a stop, and, where file storage is on,
  a request to list the files it has a record of for that person or to copy one to the website again. The relay never
  carries a file's contents or path, a tool call's result, or the full request sent to a model; file storage, below,
  uploads a returned file's contents by another way, never its path. It travels encrypted between your
  browser and your server, through the Company's servers, which deliver it and do not store it; the Company's provider
  can see when frames pass and roughly how large they are, not what they say. Secrets asha holds are redacted first.
  `asha --cloud channels watch` allows reading only, `asha --cloud channels off` neither, and `asha --cloud telemetry
  off` stops the load figures.
- **Sharing, if you turn it on.** `asha --cloud sharing on` lets the accounts you invite on the SimplyAutonomous.AI
  website open sessions on this server as operators: asha sends each of them, in the same way, the conversations they
  started and takes back their messages, and the requests of the applications with an API of their own that they use,
  which the agents act on with every tool their recipes give them. Each of them also receives what belongs to no
  conversation, as you do: this server's load figures where telemetry is on (not the names of programs), its channels'
  names, its agents and which of them are working, and agents joining and leaving. Each person sees on the website only
  the conversations they started; you can read every one at this machine. `asha --cloud sharing off` ends their sessions
  within 5 seconds. The website's Privacy Policy says what the Company keeps of an invitation. Where file storage is on,
  an invited account's files are uploaded only after that person has accepted the website's files text for an invited
  person; the website does not show you their choice, but this server learns it, from the uploads the Company refuses
  for that reason.
- **Applications that start their own teams.** An application you open in the website, such as Image Generation,
  may ask your server to start the team it needs. `asha --login` says so with its other notices and leaves this on for
  the binding it makes; `asha --cloud apps off` stops it, `asha --cloud apps on` allows it again, and `asha --cloud
  status` shows which. In an application without an API of its own, only a session of the server's owner may ask, never
  one of a person you share it with; the request names the application and nothing else, and the server starts only that
  application's own team, on the channel the server names for it. In an application with an API of its own, a message
  you type may start the team as well. Each request is logged on the server with the account that asked and its outcome,
  never with any of your text. Such an application may also send your server one image you pick, to edit: it travels
  encrypted, in pieces, over the same session, straight to your server, which writes the pieces to a private folder
  under your asha home until it has the whole and then stores it in that application's channel as any file you attach
  locally, removing the pieces; it has no size limit, but is refused if it would leave the disk with less than 1 GiB
  free. Nothing of it is stored by the Company. Only the server's owner may send one; the server logs its size and
  outcome, never its name. An application with an API of its own may also be used by a person you share the server with,
  each as their own user on the server; `asha --cloud apps off` stops it and `asha --cloud channels watch` allows
  reading only.
- **File storage, if you agree to it.** Where the Company offers it, `asha --login` shows the files text after the
  channels' and asks you to agree, and `asha --cloud artifacts on` does the same on a server bound earlier; it works
  only while channels are `on` or `watch`. While it is on, asha uploads each file an agent returns in a reply it relays
  to the website, as the agent returned it, with its name, its type, its size, its SHA-256 and its channel's name, and,
  for a PNG, JPEG, GIF or WebP image of any file size and at most 268,435,456 pixels, a JPEG thumbnail of at most 320
  pixels and 100 KB, made in a sealed container in asha's VM with no network. It goes over HTTPS, straight to the Company's storage, not in a live
  session, and is not covered by that session's encryption. The Company stores it readable: its systems, and the
  people who administer them, can read it; it is protected by access controls and by encryption of the disks, not by a
  key only you hold. It is kept 7 days and deleted, normally within about two days after; the account's signed-in
  browser, and anyone who can sign in to that account, can open it, also while this server is off. A file older than
  7 days stays here and is uploaded again only when you ask from the website. `asha --cloud artifacts off` stops new
  uploads within 5 seconds; files already uploaded stay until they are 7 days old or are deleted on the website. If
  the files text changes, nothing is uploaded until you agree again. The limits, and what the Company does with a file
  it is told is unlawful, will be in the website's Privacy Policy and Terms of Use when the Company offers file
  storage; they are not there yet.
- **Using your server's models from another computer, if you turn it on.** Where the Company offers it, you can let
  programs on another computer of yours, such as a coding tool, use the models on your own server through the standard
  OpenAI interface. On that computer, `asha --connector pair` runs the same kind of device flow as a binding: it sends
  the Company a new public key (the private key stays on that computer), that computer's network name, its platform and
  its asha version (the name may include a person's name, as a server's may), and you confirm the code on the website,
  choose the server and approve the email sent to your account's address. It never starts asha's daemon or VM there.
  `asha --connector serve` then answers only on that computer's own loopback address (`127.0.0.1`), only to a request
  that carries the local key `pair` printed, and carries each request to your server in a live session encrypted between
  that computer and your server, which the connector checks by your server's own key; the Company's systems deliver it
  and keep none of it. Your server answers only after you run `asha --cloud inference on models=<id>[,<id>…]` there,
  only for the models you named, at most the number of requests at once you set (1 to 4, 2 unless you say), and only in
  a session of the server's owner, never one of a person you share it with; `asha --cloud inference off` closes every
  such session within about 5 seconds. Each side logs each request on its own computer: the server its time, model,
  status, token counts, duration and sizes (in two log lines, the relay's and the model call's, and a trace span holding
  no text), the connector the same without the token counts; neither logs or traces any text of a request or an answer,
  nor keeps a transcript, and the server logs no model name a caller gave that you did not allow (the connector logs the
  name its program asked for, as given). Any program that runs as your user on the paired computer can read the
  connector's file and use what it holds, so pair only a computer you control. While `asha --connector serve` runs, the
  connector calls the Company with its token to open each session, keep it alive and renew the token. `asha --connector
  forget` deletes the Company's record of the pairing first and then the connector's file; its log stays until you
  delete it. The Company does not offer this yet: until it does, pairing fails and nothing is relayed, and what it keeps
  of a pairing will be in the website's Privacy Policy when it does.

## What the Company receives

Only what you choose to send us:

- **Cloud Connect reports**, if you turn Cloud Connect on, as described above. Live sessions, and the channels in
  them, pass through the Company's servers encrypted and are not kept; the Company keeps only the daily counts above.
- **Stored files**, if you turn on file storage, as described above: kept readable for 7 days, with their names,
  channels and thumbnails.
- **A pairing**, once the Company offers it, if you pair another computer with your server, as described above: what
  that computer sends when it is paired, the server it may reach, and when it was last used. The requests it relays and
  their answers pass through encrypted and are not kept.
- **Email** to admin@simplyautonomous.ai — for example a security report or a licence request. We use it to answer
  you and to act on what you sent.
- **Contributor licence agreements.** When you agree to the [Contributor Licence Agreement](./CLA.md), we keep a record
  of it: your name, your GitHub account, the email address you give, the agreement's version, the date and a link to
  where you agreed (for an organization, also its legal name and the signer's name and role). We keep it so that we
  can show we have the right to license your contributions, for as long as any of them is part of asha and as long
  afterwards as the law requires. We keep it in the Company's own records, not in any asha repository.

We do not sell personal data. We share it only when the law requires, to protect our rights (for example to show
that we may license a contribution), or with anyone who takes over asha, under this policy.

## Your choices and rights

You can ask to see, correct or delete what we hold about you by writing to admin@simplyautonomous.ai. If you ask us to
delete a contributor agreement record, we may need to remove your contributions from future releases first, because
the record is what lets us keep licensing them.

asha is not directed at children under 13, and we do not knowingly receive their personal data.

## Changes

Each release of asha carries the policy that applies to it, with its effective date. If we change it, the new policy
comes with a later release.

## Contact

SimplyAutonomous.AI, LLC, 5900 Balcones Dr Suite 21007, Austin, TX 78731 — admin@simplyautonomous.ai.
