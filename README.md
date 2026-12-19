# Copilot Web

`copilot-web` is a small localhost browser interface for the locally installed
GitHub Copilot CLI. It starts Copilot in Agent Client Protocol (ACP) mode and
keeps the model, tools, authentication, and workspace local.

## Intended use

`copilot-web` is a personal tool: one developer runs it on their own machine,
under their own macOS account, for their own work. It is not a multi-user or
remote service.

- The server listens on `127.0.0.1` only. Use it from a browser on that same
  machine at `http://127.0.0.1:8765` or `http://localhost:8765`.
- Any process running as your account can already do what the server can, so
  the server does not defend against that. Its protections target web pages
  from other sites you visit: requests are accepted only when the `Host` header
  is the local address, terminal requests also need a matching `Origin`, and the
  session cookie is HttpOnly and `SameSite=Strict`.
- Do not share the machine account, expose the port, or put the server behind a
  proxy or tunnel. Such setups send a different `Host` header, which the server
  rejects.

## Supported features

- Start a new conversation from the browser.
- Start new conversations in `~/projects` by default.
- List all conversations exposed by Copilot ACP, including sessions from other
  workspaces.
- Show each conversation's title, last activity, and working or queued status.
- Rename conversations from the browser with titles up to 100 characters;
  custom titles are stored locally and survive browser and server restarts.
- Archive conversations after confirmation. Archived conversations move to a
  collapsed **Archived** section at the bottom of the list and stay there after
  refresh. You can read, rename, restore, or delete them. The composer hides
  model settings and usage dropdowns until you restore the conversation.
  Restore it before sending messages or resuming paused work. Archiving is local
  to Copilot Web and does not change the Copilot CLI session; it is refused while
  a conversation is working or has queued prompts.
- Ask in a separate conversation: on a completed Copilot reply, choose the
  branch icon beside the copy icon. The branch keeps history through that reply,
  never later replies, even while Copilot works in the source conversation. A
  reply that requested tools can be branched once its tool results are saved.
  If a live reply arrives without a message ID, Copilot Web checks recent saved
  history and shows the icon once it can verify the reply's branch point.
  The branch opens right away, is nested under its source in the
  sidebar, and shows a banner with a link back to the source. A branch's
  AI-credit usage counts only credits spent since it was created; the banner
  notes the credits carried over from the source, and a session limit is shown
  against the whole session total. The branch icon is hidden when the installed
  Copilot CLI does not provide `sessions.fork`. Selecting text in a user message
  or a Copilot reply shows a branch icon beside Ask Copilot. It attaches the
  excerpt to the new composer and keeps history only through the message it came
  from. If the selected message isn't saved or is still in progress, the branch
  keeps only the earlier saved context.
- Delete conversations in the background. Confirmation immediately opens a new
  conversation if you are viewing the one being deleted. Its sidebar row shows
  **Deleting** until deletion finishes, without blocking other conversations;
  failures leave it available to retry and show an error in the current chat.
- Select an existing conversation and load its latest messages, fetching older
  history automatically when scrolling upward.
- Bound history pages by both message count and bytes while retaining loaded
  transcript pages and drafts as you switch conversations.
- Show each completed user message and Copilot reply's recorded date and time
  in the browser's local timezone, using **Today, 1:18 PM** for messages from
  today and the date for older messages; the tooltip gives the full date and
  time. Interrupted or otherwise untimestamped messages show no timestamp.
- Switch between conversations while another conversation is working; each
  conversation keeps its own transcript, prompt queue, draft, attachments,
  selected passages, cancellation state, streamed activities, and usage.
- Recover an in-progress prompt after a browser refresh and continue showing
  its streamed result.
- Keep newly created and live conversations visible while the CLI's persisted
  conversation list catches up. Refresh restores the selected conversation by
  its saved ID rather than treating an incomplete list snapshot as deletion;
  a failed history load keeps that selection available for retry, unless the
  server reports that the conversation no longer exists.
- Keep newer activity timestamps when an older history response arrives, and
  leave a newly opened conversation and its draft alone during background
  creation or prompt recovery. Recovery is ordered within each conversation,
  while independent conversations resume without waiting for each other's
  replies. A send stopped by a failed latest-history load is not queued
  for automatic replay, so an explicit retry cannot send it twice on refresh.
- Keep each send bound to its original conversation: a creation failure never
  redirects it to whichever conversation is currently selected. Draft text and
  attachments composed after **Send** remain intact while creation finishes,
  including edits in the same composer and files that are still being read.
  A first message leaves the composer as soon as it is sent and appears in its
  conversation at once; if creation fails, it returns to the composer, or stays
  in the review list above the composer if you typed a new draft or clicked
  **New conversation** in the meantime.
- Preserve submitted messages across an immediate refresh, even while the first
  conversation is still being created. Pending sends are kept in this tab's
  browser session storage until delivery is confirmed, including when a refresh
  aborts the creation request. Retries reuse the same
  conversation and prompt rather than sending either twice. Manually retrying
  after a lost creation response also reuses the original creation request,
  rather than leaving a duplicate empty conversation. If browser storage
  is unavailable or full (for example, with large attachments), an explicit
  warning asks you to keep the page open until sending finishes. Pending sends
  with recorded native acceptance are not resent after a server restart.
  Uncertain older sends appear separately above the composer with **Restore
  draft** and **Dismiss** actions, plus a one-time warning. They never fill the
  composer automatically, overwrite an existing draft, block newer sends, or
  repeat that warning on each refresh, including while Copilot is thinking.
- Reload a conversation after a CLI crash without duplicating its history or
  showing historical messages as new output.
- Send prompts and receive streamed Copilot responses.
- Compose rich-text prompts: preserve bold, italics, lists, and code when
  pasting from web pages or Markdown, and format Markdown as you type.
  **Enter** sends; **Shift+Enter** adds a line or list item, **Tab** /
  **Shift+Tab** nest or unnest list items, and **Ctrl/Cmd+Z** undoes edits.
  Prompts are sent as Markdown and retain their formatting in conversation
  history, including after a page reload. Literal Markdown characters in rich
  text are escaped on send so they do not become unintended formatting.
- Select text in a user or Copilot message, or in a file's diff, and choose
  **Ask Copilot** to type or dictate a question next to the selection. **Enter**
  or clicking the arrow adds the question and passage to the draft without
  sending; **Cmd+Enter** (**Ctrl+Enter** on other platforms) sends the draft. The field
  expands as you type; **Shift+Enter** adds a line. Hover over the arrow to
  see the add and send shortcuts.
  Repeat to add several questions to one message. Leave the question blank to
  attach just the passage. If you leave the main message blank, only the
  selections and any inline questions are sent. They appear as cards without a
  separate chat bubble. Composer cards and sent-message cards return to their
  source and briefly highlight the selected text. If a diff changes while you
  type, you can still add the original selection. Sent-message formatting is
  restored after a browser refresh. This formatting is stored in browser
  storage, capped to recent entries, and pruned when a conversation no longer exists.
- Next to **Ask Copilot**, choose the **EN** or **DE** speaker to read the
  selected text aloud in English or German. Click the same speaker again to
  stop; choosing the other one switches language. With
  `PROJECT_ID` and `API_SECRET_KEY` set, playback uses Gemini 3.8 Flash-Lite
  TTS on Google Cloud (Vertex AI) with the language set to `en-US` for **EN** or
  `de-DE` for **DE**. The speaker shows a cloud badge because the selected text
  is sent to Google. Turn off **Cloud TTS** in **Voices** to use local voices
  instead. Without those variables, playback uses the browser's
  built-in speech synthesis with a local system voice for that language
  (preferring en-US and de-DE); it never falls back to another language or to a
  remote/cloud voice. If no matching local voice is installed, the speaker is
  shown as unavailable and explains why. A Google error also plays the selection
  with the local voice. Reading stops when you switch or start a conversation,
  start voice input, or hide the tab.
- Dictate into the message composer with the microphone button; interim speech
  appears as text while recording, and the cross button stops recording while
  keeping the draft. This requires browser speech-recognition support and
  microphone permission in a secure context (HTTPS or localhost).
- Send another prompt while Copilot is working to interrupt the active turn;
  the new prompt is submitted as soon as cancellation completes.
- Queue multiple prompts while an interruption is in progress; they are sent
  sequentially.
- Use **Pause** between the microphone and the red **Cancel** button to ask
  Copilot to stop the active turn and save the conversation as paused. **Resume**
  reopens the task with an explicit continuation prompt in the same conversation,
  even after a Copilot Web restart. This keeps the conversation and partial work,
  but does not freeze or resume an individual tool process. **Cancel** stops the
  current turn without saving a resumption state.
- The **Session** button (coins icon) shows conversation AI credits used whenever
  the Copilot CLI reports them through ACP, alongside the credit limit if set.
- The composer shows the active model, context window, and reasoning effort in
  one **Model settings** button. On narrow screens the button shows just the
  model name. Hover or activate the button to access all three settings.
- Hover or activate **Session** for credit and context details, or to set an
  optional per-conversation limit of at least 30 AI credits. Set it
  before the first prompt or change it when the conversation is idle. After the
  conversation starts, the limit survives page reloads and server restarts.
  Copilot Web requests cancellation when reported usage reaches the limit and
  rejects new prompts until the limit is raised or removed. The session button
  shows a warning when the limit is reached and shows the context percentage
  when the context window is at least 90% full. Enforcement
  depends on ACP usage reporting and does not constrain other clients or work
  already in flight.
- Hover or activate **Quota** (pie chart icon) to see account quota details.

  **TODO:** When Copilot CLI exposes native session credit limits over ACP,
  delegate enforcement to the CLI instead of having Copilot Web monitor usage
  and cancel prompts.
- Show Copilot reasoning text when the ACP stream or persisted history exposes it.
- Display tool activity while Copilot works, summarized by the latest tool
  call (for example, "Run tests and 2 other tool calls").
- Retain recent Thinking text and tool progress after refresh in paged
  conversations, including activity that is not yet in the native journal.
  Activity stays beside its source user message or visible Copilot reply;
  updates received during history loading are merged without repeating them.
  Native messages and ACP activity share a snapshot sequence, so newer Thinking
  text and tool completions received during loading cannot be replaced by an
  older history response. This sequence affects display recovery only, not the
  native AI conversation.
  Completion fallback retains each text chunk's original identity, so command
  replies already restored from history are not appended again. Distinct chunks
  with identical text remain separate and retain their original order.
  Complete persisted reasoning fills in missing cached fragments after cache
  eviction; overlapping fragments appear once, in chronological order. A tool
  stays in its original Thinking panel even when its completion arrives after
  another visible reply. Its recorded name is restored when the cached start
  event is missing, without replacing newer descriptive live metadata.
  If cached activity exceeds its display budget, large tool output is omitted
  before reasoning and tool progress, and a history warning explains any loss.
- Toggle **Keep awake** in the **More actions** (⋯) menu, directly below **Eye
  care**. Its row shows a check or cross on the coffee-cup icon, and toggling it
  keeps the menu open. It uses the browser's Screen Wake Lock API to prevent the
  display from sleeping and normal display-sleep-triggered locking while this tab
  is visible, without starting a native process or video. It pauses when the tab
  is hidden or the browser releases the lock, and automatically requests a new
  lock when you return to the tab. Request failures are shown below the message
  bar; toggle Off and On to retry a browser-released lock.
  Keep awake defaults to Off until enabled. Your On/Off choice is stored in the
  browser and restored after a page reload, requesting a new wake lock once the
  tab is visible. It remains independent of the selected conversation and
  releases the current lock on navigation or closing the tab.
  Browser request or release failures do not change your saved choice. If On,
  returning to the tab or refreshing retries a failed request.
  It requires a supported browser and HTTPS or localhost; unsupported browsers
  show a disabled button. Manual and company-enforced locks are unaffected.
- **Voices** in the **More actions** (⋯) menu, directly below **Keep awake**,
  opens the **Voices** dialog. Its **Use Cloud TTS** checkbox turns reading
  aloud with Gemini TTS on Google Cloud on or off. It is on by default when
  `PROJECT_ID` and `API_SECRET_KEY` are set; turning it off uses local system
  voices and sends no selected text to Google. Without those variables, the checkbox
  is disabled and its hover text says Cloud TTS is not set. English and German
  each have a tab that lists the 30 prebuilt Gemini voices, with **Play** for a
  short sample and an optional tone of up to 210 characters. Samples send their
  text to Google, are cached for the session, and are off while Cloud TTS is
  turned off. Choices are saved in the browser, and the server accepts only the
  listed voice names.
- **Eye care** in the **More actions** (⋯) menu is on by default. Its row shows a
  check or cross on the eye icon, and toggling it keeps the menu open. While it
  is on, a reminder appears every 20 minutes from
  9:20 through 16:40 (9:20, 9:40, 10:00, and so on to 16:40), Monday to Friday,
  in local time. It suggests the
  [20-20-20 rule](https://www.aoa.org/healthy-eyes/eye-and-vision-conditions/computer-vision-syndrome)
  from the American Optometric Association: look at something about 20 feet away
  for 20 seconds. **Start counter** counts down from 20 to 0, ticking each second
  and playing a different chime at 0. Starting it hides the button, and a green
  tick replaces the 0 when the count finishes. The speaker icon turns that sound
  on or off. Dismiss closes the reminder and stops the counter, which brings the
  button back. Escape dismisses it, and Enter
  does too unless a counter control has focus. Reminders appear
  while this page is open; turning Eye care on does not show the 20-minute slot
  already under way. Your choices are stored in the browser.
- Reload MCP connections using **Reconnect tools** in the **More actions** (⋯)
  menu, even when Copilot says a
  tool is unavailable without attempting a call, or after refreshing the page.
  This uses the native `/mcp reload` ACP command without restarting the CLI,
  rerunning earlier actions, or clearing your draft.
  On a new conversation, the first click creates it with the composer's model,
  context, and repository, as sending a first message would, then reloads. The
  conversation stays empty until you send a message.
  The reload control remains disabled while any conversation has an
  active or queued prompt, including background conversations.
  Server activity is tracked separately from local prompt queues, and delayed
  session or status responses cannot overwrite newer activity notifications.
- Approve or reject Copilot tool permission requests from the browser.
- Cancel an in-progress prompt.
- Switch the active model when Copilot exposes model choices.
- Select the available reasoning effort levels.
- Choose a custom agent from the ⋯ menu when the conversation's folder has agent
  files in `.github/agents/` or `~/.copilot/agents/`. A new conversation lists the
  agents of the repository picked in the Repository panel.
- Choose between the default and long tiers.
- Attach files of any type to prompts by pasting, dragging and dropping, or
  using the attachment picker.
- Preview internal files linked from messages with syntax coloring based on
  their file type, without changing source text or whitespace.
- Edit text files from their preview with the edit icon, then save with
  **Save**. Edits follow the same file access rules as previews. Saving keeps
  CRLF line endings and is refused if the file changed after it was opened.
- Render common Markdown formatting in user and assistant messages, including
  emphasis, headings, lists, links, inline code, code blocks, and quotes.
- Use a light or dark theme, defaulting to the browser/system theme.
- Scroll conversation history independently from the chat area.
- Jump to the latest message using the floating down-arrow button that appears
  when you scroll up; new responses keep your reading position until you return
  to the bottom.
- Collapse or expand the conversation sidebar; its state is remembered in the
  browser.
- Restart or stop copilot-web from the sidebar footer, next to the connection
  status. The buttons run `cpw restart` and `cpw stop` after a confirmation, so
  they need the [macOS `cpw` command](cpw-installer/macOS/README.md); without it
  they explain how to install it. Restart reloads the page when the server is
  back. Output from these commands is appended to
  `~/Library/Logs/copilot-web/cpw.log`. Running prompts and terminals end, and
  after a stop, run `cpw start` in a terminal.
- Open an interactive terminal for the selected repository from
  **More actions** → **Terminal**, next to the Repository panel's tabs; see
  [Interactive terminal](#interactive-terminal).
- Review uncommitted changes and browse files in the **Repository** panel
  (**More actions** (⋯) menu in the message bar, or `Ctrl+Shift+G`). It opens on
  **Current changes** by default. The tabs are icons; hover over one to see its
  name. **Files** is the first tab: a tree of the
  repository's files and folders as they are on disk, including ignored and
  untracked ones. Names starting with `.`, such as `.env` and `.git`, are hidden
  until you turn on **Hidden files** in that tab. The server sends them only
  while it is on. Folders open and close as in the picker, and selecting a file
  opens it in the file preview. **All changes** lists every uncommitted file in
  the repository.
  **Current changes** lists only the files
  this conversation has edited with `edit`, `create`, or `apply_patch`; changes
  made by shell commands are not included. Its list is read from the
  conversation's history, so it survives server restarts and resumed
  conversations. If Copilot's history is unavailable, it covers only edits seen
  since the server started. Staged and unstaged files are
  listed in separate sections; a file with both kinds of change appears in each.
  Stage or unstage a file with its row button, the diff's **Stage** or
  **Unstage** button, or `S` on the highlighted row. After staging, the diff
  moves to the first unstaged file, or closes when none is left. **Stage all** in
  the Unstaged changes heading stages every unstaged file listed under it, new files
  included. Conflicted files are left out, so resolve those per file. With a filter
  on, only the matching files are staged. **Unstage all** in the Staged changes
  heading moves the staged files listed there back to unstaged. An unstaged
  file's row and its diff (beside **Stage**) also have a **Reset** button: after
  confirmation it discards that file's unstaged changes, or deletes the file if Git
  doesn't track it yet. The diff's **Edit** button, next to **Reset**, opens the file in
  the file preview editor and reloads the diff after you save; it is hidden for deleted
  files, folders, binary files, and files too large to diff. The panel shows status,
  line counts, renames, and renders unified diffs with line numbers. It offers
  **Ask Copilot** (inserts a reference into the message without sending),
  **Attach diff**, copy actions, a wrap toggle, and a full-file view. Selecting
  diff text opens the same inline **Ask Copilot** flow; its card reopens the diff and
  highlights those lines. The
  repository is the one containing the conversation's newest successful `edit` or
  `create`. That is found by replaying the conversation's history once, then followed
  live as Copilot edits files, whether the panel is open or closed. Without such an edit, it is
  the conversation's working directory when that is inside a git repository; otherwise a picker lists the repositories under `COPILOT_PROJECTS_DIR`
  as a collapsible folder tree. Folders start collapsed and expand on click or
  with the arrow keys. Repositories up to three levels deep are listed; folders
  inside a repository and hidden or `node_modules` folders are not searched. A
  repository you pick takes precedence over the automatic choice and is remembered
  per conversation. Picking a repository for a new conversation shows its branch
  and any ahead or behind counts right away. The picked repository becomes the
  conversation's working directory, so Copilot starts there and the message is
  sent unchanged. In a conversation that already has messages, picking a
  repository reloads the conversation in that directory and shows a notice in the
  transcript. The next normal message then tells Copilot once that its working
  directory changed (slash commands wait for that message). The picker is locked
  while a reply runs or the directory is changing, and messages wait during a
  change. Until you pick a repository, the first edit in another repository moves
  the working directory there silently, and the conversation then counts that
  repository as chosen. From then on, when Copilot edits files in another
  repository and the automatic choice moves there, the panel offers **Use as
  working directory** and **Dismiss**, even when you have picked a repository.
  After that, the picker and the working directory never change without your
  choice. While an offer is pending, the more-actions button
  shows a message icon in the change dot's place, in the same color, and its label
  says a repository decision is pending. Use or Dismiss clears it. The
  transcript shows only your text, hiding the
  working-directory note. The panel refreshes after Copilot tool activity and prompt
  completion, on window focus, when you select a tab, and on demand (`R`).
  Inside the panel, `↑`/`↓` and
  `Enter` select and open files, `N`/`P` move between hunks, `W` toggles wrapping,
  `⌘J` resets the highlighted file or the file open in the diff (with the same
  confirmation as its **Reset** button), and `Escape` returns to the list or closes
  the panel. **Expand** in the panel header fills the window with the panel by hiding
  the sidebar and conversation; Ask and Attach restore the previous width, since they
  insert into the composer.

New conversations start in the repository picked before their first message, or
in `~/projects` otherwise. Copilot can then navigate to repositories below
`~/projects` when prompted. Resumed sessions use the working directory recorded
with the original session.

Once a conversation has started, the next click on **New conversation** reloads
the Copilot CLI defaults from `$COPILOT_HOME/settings.json` (default:
`~/.copilot/settings.json`): `model`, `contextTier`, and `effortLevel`.
Browser settings from the previous conversation do not carry over. A new
conversation that has not been sent yet keeps its draft, repository, model,
context, and reasoning selections when you switch to another conversation and
return. The backend applies the selected settings to the ACP session before the
first prompt. After starting a conversation, changes to model, context, or
reasoning apply to its next prompt.
The model and reasoning controls use the options advertised by the installed
Copilot CLI. Changing the model refreshes the available reasoning options using
the selected context profile. If the saved reasoning effort is incompatible
with the selected model, the app starts that model's ACP process with the
model's advertised default from the Copilot SDK model list, so the CLI does not
reject the saved effort. You can then select any effort the model advertises.
The Agent row is in the ⋯ menu, directly above Terminal, and appears when the
conversation's folder has custom agents or an agent read error. It shows the
current agent and expands to the agents the installed Copilot CLI advertises,
with Copilot as the default. Picking a repository for a new conversation switches
the list to that repository's agents. Refresh the browser after adding, removing, or renaming
agent files in the conversation folder's `.github/agents/` directory. When the
conversation is idle, Copilot Web refreshes the agent list without restarting
the server or changing the saved conversation's history.
Unreadable agent files appear as disabled entries with the error on hover. If
the whole folder can't be listed, the picker shows a disabled folder entry
instead. Neither prevents you from continuing the conversation. Refresh after
restoring read access.
A repository agent can set `argument-hint: "Enter a file path or say current diff."`
in its YAML frontmatter to guide users in the empty composer. Copilot Web only
shows the hint when it can match the selected agent to that profile. The hint is
not sent as part of the prompt. Refresh the browser to pick up edits to the hint.
Context is passed explicitly to the CLI as `--context default` or
`--context long_context`. Each model/context profile
uses a separate reusable ACP process, with the model also passed as `--model`
and, when needed, `--reasoning-effort`.
Changing model or context reloads the conversation through the selected profile,
preserving its history and compatible reasoning preference. Each conversation's
last-used context, model, reasoning, and agent are stored in
`~/.copilot-web/session-preferences.json`, so reopening it, including after a
server restart, restores that profile instead of the current selector or
Copilot defaults. Profile changes and
prompts are serialized per conversation, while cancellation and permission
responses remain available. Before the first prompt, changing profiles recreates
the empty native session and updates its ID without losing the browser draft
or attachments. This avoids ACP's
model-setting RPC resetting the context tier, including when the model has not
changed. The context meter shows the actual size reported by ACP after a prompt,
not an inferred size from the selected tier. This can differ from the CLI's
full-window display: with CLI 1.0.95, Opus 5.5's 1M long-context window is reported
as 968K by ACP. See
https://github.com/github/copilot-cli/issues/4275 for the upstream ACP issue.

The theme control cycles through **System**, **Light**, and **Dark**. System
follows the browser's `prefers-color-scheme` setting; an explicit light or dark
choice is stored in the browser until System is selected again.

## Requirements

- Node.js 24 or newer
- GitHub Copilot CLI 1.0.95 or newer for ACP context startup/resume; native
  message timestamps require the SDK/CLI `sessions.readPersistedEvents` API
  (verified with CLI 1.0.97)
- A completed `copilot login`
- A `~/projects` directory containing the repositories to work with

Recorded user-message and reply timestamps use Copilot's persisted native
message events. The server reads those events through the discovered Copilot
SDK and the normal `copilot` executable;
it does not create, resume, or activate a conversation to read history, rewrite
the transcript, or store timestamps in a separate file. The displayed local
date and time are in a separate `<time>` element, outside the Markdown body and
copied message content. ACP continues to provide tool, reasoning, and
configuration activity.

Persisted-history reading depends on an experimental SDK/CLI API, available in
the tested Copilot CLI 1.0.97 release. If the API is unsupported or a history
read fails, Copilot Web falls back to ACP replay; older ACP-only messages may
not have timestamps. A message without a
recorded event timestamp never receives an inferred or current time. Copilot
does not record command output such as `/mcp reload` (used by **Reconnect
tools**), so it is shown without a timestamp.

### Display history and AI context

History pagination changes only the web transcript, not the native conversation
or the AI request. The bridge still restores the original session through ACP
and sends only the new prompt and attachments to that same session ID. It never
constructs the model's context from the visible messages, truncates the native
journal, or creates a replacement session to evict a display cache. Model,
context-tier, reasoning, cancellation, and permission behavior are unchanged.
Copilot's own context-window limits and compaction still apply independently.

With the backward persisted-history API (verified with CLI 1.0.100), pages
target a 128 KiB persisted-event payload and contain at most 20 displayable
user or assistant messages. Empty assistant events that only request tools and
their tool activity do not consume the message count, so a tool-heavy turn can
span more event records. If the newest bounded page contains only tool activity,
the browser continues through bounded pages until recent chat is available or
it reaches a 32-page scan safety limit. Older turns load as the reader scrolls
upward. The byte budget can stop a page after only one or two
long messages; it is not a fixed 20-message allocation. One indivisible oversized
event is returned alone and intact rather than silently truncating its text or
attachments. Supplemental ACP text/activity and live updates have separate
bounded buffers. These are payload/cache budgets, not hard limits on browser or
CLI RSS.

The browser retains every page it has loaded and renders those messages in one
chronological transcript; it does not evict newer rows or replace them with
estimated-height spacers. Scrolling upward automatically fetches the next
bounded page, preserving the visible message's position. The down-arrow returns
to the latest loaded messages. Jumping to an unloaded selected passage opens
the containing page and offers **Return to latest messages**; sending from
there restores the latest page without changing the session or prompt.

The server retains bounded recent ACP replay and native-message caches rather
than whole replay streams for native-backed conversations. Historical ACP
replay is not broadcast through SSE. Display cursors are bounded and
short-lived; concurrent requests share a native continuation, failed reads can
be retried, and expired cursors can be rebased using the oldest visible native
message ID. Selection links use
stable native message IDs to fetch an unloaded source passage. History-only
requests never activate a session or submit a prompt.

For a new active conversation, refresh can use its complete recorded live
snapshot while the native journal is still being saved. This is used only while
the entire snapshot fits one history page and neither live cache has been
truncated or evicted. Older or larger histories still use persisted pagination
or the explicit replay fallback.

The initial ACP restore still replays history internally because this CLI does
not advertise no-replay resume. Native AI-session state and its lifetime are
deliberately not evicted by the web cache policy. If the persisted-history API
is unavailable or fails, the bridge falls back to a complete ACP replay of the
same native session. If that session is already active, it closes and reloads
the same session before replaying; it does not create a new session or change
the model context. If a complete replay cannot be performed safely, the load
fails explicitly and keeps the previously displayed transcript instead of
showing a truncated cache as complete history.

## Running

```shell
npm install
npm run build
npm start
```

Open the URL printed by the server, normally:

```text
http://127.0.0.1:8765
```

New browser conversations stay out of session history until the first message is
sent; the Copilot session then starts in the repository picked before the first
message, or in `~/projects`. Existing ACP sessions are
listed across all workspaces visible to the current Copilot CLI account and are
loaded using their recorded working directory.

Custom conversation titles are stored in
`~/.copilot-web/session-titles.json`. Archived conversations are recorded in
`~/.copilot-web/session-archive.json`, and the conversations branched from a
reply are linked to their source in `~/.copilot-web/session-branches.json`.
Cumulative conversation AI-credit usage is
stored in `~/.copilot-web/session-usage.json`, and last-activity timestamps used
for sidebar ordering are stored in `~/.copilot-web/session-activity.json`.
Per-conversation context, model, reasoning, and agent preferences are stored in
`~/.copilot-web/session-preferences.json`. The repository picked for a
conversation and any pending repository suggestion are stored in
`~/.copilot-web/repository-records.json`, so they follow the conversation across
browsers and server restarts. The picked repository is the conversation's
working directory: it is applied when the conversation loads, because the
Copilot CLI does not keep a changed working directory.
These are web-interface metadata and do not modify the underlying Copilot
session transcript. Selecting or loading a conversation does not update its
last-activity timestamp or move it to the top of the sidebar, including after
a refresh. Submitting a prompt updates the ordering as it starts and finishes.
Replayed messages, tool updates, and usage or session metadata cannot change
the timestamp, even if they arrive after history has loaded. A missing
activity time stays unknown when a conversation is opened.
Replayed native events are historical: opening or switching a conversation does
not count old usage again or treat it as new activity.
Writes to each metadata file are serialized and replace
the file atomically; graceful shutdown waits for pending writes. Deleting a
conversation also removes its metadata, and the API reports any metadata
cleanup failures to the browser. These guarantees apply within one server
process. Multiple server processes using the same home directory are not
coordinated, so run only one instance at a time.

The server binds to loopback only and does not enable `--allow-all`,
`--allow-all-paths`, or `--allow-all-urls`. Tool permission requests are
forwarded to the browser and must be answered there.

To launch the local Copilot process with the equivalent of
`copilot --allow-all`, opt in when starting the web server:

```shell
COPILOT_ALLOW_ALL=true npm start
```

This disables tool, path, and URL permission prompts for the Copilot child
process. Keep the server bound to loopback and do not use this mode for a
shared or untrusted environment.

Set `COPILOT_WEB_USER` when starting the server to include your name in the
browser title and the sidebar title:

```shell
COPILOT_WEB_USER=YourName npm start
```

This displays `YourName's Copilot Web` and uses `Y` as the brand mark. If
`COPILOT_WEB_USER` is unset or empty, the interface uses `Copilot Web` and the
brand mark uses `C`.

## Interactive terminal

The terminal is on by default; `npm start` is all it needs. Choose
**More actions** → **Terminal** to open a shell in the selected repository, or
in your projects folder when none is selected. Nothing starts until you choose
it: selecting a repository never starts a terminal. **More actions** →
**Repository** shows the changes view you last used. Each terminal is a real login shell
(`$SHELL -l`) with a PTY, so
`mvn`, `git add -p`, `vim`, `Ctrl+C`, and job control behave as in Terminal.app.
Reloading the page restores the screen of a running terminal.

> **Security:** the terminal is always available while the server runs. It gives
> anyone who can use the Copilot Web browser session a shell as your macOS user.
> The server listens on `127.0.0.1` only. Every request must use the local `Host`
> address, and terminal requests also need the browser session cookie and a matching
> `Origin`. The starting directory is not a sandbox: the shell can `cd` anywhere.
> `COPILOT_ALLOW_ALL` does not affect the terminal.

- Terminal input and output are never sent to Copilot, logged, or saved to disk.
- Terminals end when the server stops (`cpw stop`, `cpw restart`, or Ctrl+C), including
  their running jobs. Closing a tab stops its shell; a background job started with
  `nohup` or `disown` is not hunted down.
- At most 8 terminals run at once (`COPILOT_WEB_TERMINAL_MAX` changes this, 1–32).
- New runtime dependencies: `node-pty` (optional; native, prebuilt for macOS and
  Windows), `ws`, `@xterm/xterm`, `@xterm/headless`, `@xterm/addon-fit`,
  `@xterm/addon-web-links`, and `@xterm/addon-serialize`. If `node-pty` cannot
  load, the server keeps running and the terminal stays off; the log says why.
- npm can install `node-pty`'s `spawn-helper` without its execute bit, which makes
  every spawn fail with `posix_spawnp failed`. The server restores the bit at
  startup. If that is not possible, run `chmod +x` on the reported file.

## Current limitations

- This is a single-user local interface. It is not intended to be exposed to
  a network or used as a multi-user service.
- The interactive terminal does not persist across server restarts, has no
  command presets or search yet, and is not supported on Windows.
- Reading aloud with Google Cloud sends the selected text to Google, and Voices
  samples and tone text go to Google too. Without `PROJECT_ID` and `API_SECRET_KEY`, or
  with **Cloud TTS** turned off in **Voices**, the text stays on this machine.
- Voice dictation uses the browser's Web Speech API, not a local speech model.
  Recognition availability and language support depend on the browser, and its
  speech-recognition service may process audio remotely. Dictation stops when
  switching conversations or hiding the tab.
- The workspace is Copilot's default context and working directory, not an
  absolute security boundary. Copilot may access other paths when explicitly
  permitted by the CLI.
- Session deletion requires either ACP `session/delete` support or the native
  Copilot CLI deletion fallback. The fallback uses the installed Copilot SDK
  deletion RPC and falls back to `/session delete <id> --yes --local-only`.
- A browser session is authenticated with a local, HttpOnly cookie issued by
  the server. Start the server locally and do not share that cookie or expose
  the port beyond loopback. Requests whose `Host` header is not `127.0.0.1` or
  `localhost` on the server port are rejected.
- Only the selected conversation's composer and settings are shown in the main
  panel. Background conversations continue processing and show a working or
  queued indicator in the sidebar.
- MCP reloads are exclusive across conversations because ACP connections may
  be shared. The server rejects reloads while any prompt is active and rejects
  new prompts during a reload, including manually submitted `/mcp reload`
  commands.
- Prompt attachments accept any file type, with a 10-file limit, an 8 MB
  per-file limit, and a 16 MB per-message total size limit. Images require image
  support from the active agent; other file types require embedded-context
  support. Copilot CLI stores non-image attachments as temporary files with
  generated names, so the model does not see the original filename and file
  types without a known extension are saved as `.bin`. When Copilot CLI history
  retains only a temporary file reference, Copilot Web restores the attachment
  from a display-only copy in `~/.copilot-web/attachments/<conversation-id>/`.
  Images are linked to the sent message; other files can also be matched by
  a hash in their resource URI. Copies are verified when read and removed
  when the conversation is deleted from Copilot Web. Conversations deleted
  outside Copilot Web leave their copies in place. Attachments with neither
  inline data nor a stored copy cannot be shown again.
- Long-running prompt turns remain active until Copilot completes, the user
  cancels them, or a new prompt requests an interruption; they are not cut off
  by the bridge's short request timeout. A turn is stopped with a message when
  it has been silent for 60 seconds and GitHub Copilot cannot be reached on two
  checks in a row, or when it has been silent for 10 minutes. Turns waiting on a
  running tool call or a permission request are not stopped.
- Native persisted-message history is experimental and depends on the installed
  SDK and Copilot CLI supporting `sessions.readPersistedEvents`. If it is
  unavailable or unreadable, ACP replay remains available, but older messages
  may not have recorded timestamps.
- Paged history reconstructs messages, recorded reasoning, and tool activity
  from the native persisted journal. Small complete histories and compatibility
  fallback also preserve ACP-only output, such as native command replies,
  when it is retained in the recent replay cache.
- When matching complete native and ACP history, native messages are placed beside ACP tool and
  reasoning activity by conversation turn, using the tool-call IDs both sources
  share. If a turn's native and ACP messages cannot be matched exactly, that
  part of the transcript is shown from ACP rather than risking shifted or
  duplicated messages.
- The Repository panel never commits or pushes. Staging only updates the Git index,
  one whole file at a time. Reset is the only action that changes the working
  tree: after confirmation, it restores a tracked file to its staged version (or
  its committed version when nothing is staged) or deletes a new file, and it
  never touches staged changes. Folders, nested repositories, and conflicted
  files cannot be reset. Staged diffs compare the index with `HEAD`; unstaged
  diffs compare the working tree with the index, so a partially staged file
  shows both parts. The panel does not show per-turn or per-tool-call diffs.
  Repositories must be under
  `COPILOT_PROJECTS_DIR`, or be the conversation's working-directory repository or the repository of its newest edit.
  Previews and edits of files outside `COPILOT_PROJECTS_DIR` are limited to the
  files inside those repositories, including hidden files such as `.git`.
  Lists stop at 2,000 files, diffs at 1 MiB (cut at a hunk boundary), and
  untracked files over 2 MB are not diffed. Git must be on the server's `PATH`
  (for the macOS LaunchAgent, see `SERVICE_PATH` in
  `cpw-installer/macOS/install.sh`).
- Tool recovery requires the CLI to advertise the native `/mcp` command through
  ACP. Recovery waits up to five seconds for delayed command metadata and
  reports an explicit timeout if it never arrives. Cancelling during that wait
  prevents the reload. It reloads configured MCP servers but
  does not guarantee that every server reconnects successfully or permanently
  fix upstream lifecycle bugs.
  Verify recovery with a fresh tool call; a cached status is not sufficient.

## Architecture

The Node.js backend launches `copilot --acp` as a local child process and
translates ACP JSON-RPC messages into a small HTTP/SSE API. The static browser
client consumes that API; Copilot credentials, model calls, file access, shell
commands, MCP servers, and tool execution remain in the local CLI process.
Native user and assistant messages are sourced from the Copilot event stream
and read-only persisted-event snapshots; ACP remains authoritative for live tools
and configuration activity, with persisted assistant reasoning restored when
available.

## Configuration

The composer displays account-level premium quota separately from the active
session's AI-credit usage. Quota is retrieved with the authenticated GitHub CLI at
startup and refreshed whenever an AI-credit usage update arrives. If `gh` cannot
retrieve quota, the composer shows a warning in place of the numbers.

The quota button shows the percentage used (for example `63%`).
Today's usage is derived from successive quota readings and
stored in `~/.copilot-web/quota-daily.json`. Each local day starts at its first
reading, which shows `+0`; later readings add the increase since the previous
reading. Usage before that first reading, including overnight usage, is not
counted.

Hover or activate the quota button for a table of used, budget, and left AIC for the account overall,
today, and to date. Working days are
Monday to Friday minus the days off you select on the calendar under More actions
→ Days off. The daily budget is the monthly allowance divided by those working days.
The working-day number counts weekdays through today minus the selected days off
that have already passed, and the AIC limit to date is that number multiplied by
the daily budget. Days off are saved in `~/.copilot-web/quota-settings.json` with
the date they were saved on; selections saved in an earlier month count as none.

| Variable | Default | Description |
| --- | --- | --- |
| `COPILOT_WEB_USER` | unset | User name used to derive the browser title and the sidebar title with its brand mark |
| `PROJECT_ID` | unset | Google Cloud project ID for Vertex AI TTS; must be set together with `API_SECRET_KEY`. When both are set, reading aloud sends the selected text to Google Cloud. Startup stops if only one is set or either value is invalid |
| `API_SECRET_KEY` | unset | Google Cloud API key authorized for Vertex AI (`aiplatform.googleapis.com`); must be set together with `PROJECT_ID` |
| `PORT` | `8765` | Local HTTP port |
| `COPILOT_HOME` | `~/.copilot` | Copilot CLI configuration directory; used to read `settings.json` |
| `COPILOT_PROJECTS_DIR` | `~/projects` | Starting directory for new conversations |
| `COPILOT_BIN` | `copilot` | Copilot CLI executable |
| `GH_BIN` | `gh` | GitHub CLI executable used to retrieve account quota |
| `CPW_BIN` | unset | `cpw` executable used by the sidebar Stop and Restart buttons; when unset, the server looks on `PATH` and in `~/.local/bin` |
| `COPILOT_ALLOW_ALL` | `false` | Pass `--allow-all` to the Copilot ACP process |
| `COPILOT_NATIVE_SESSION_DELETE` | `true` | Enable the SDK/native CLI fallback for deleting sessions |
| `COPILOT_SDK_PATH` | auto-discovered | Optional path to the installed Copilot SDK `index.js`, used for session deletion and persisted-message history |
| `COPILOT_WEB_EDITOR_URL` | unset | Optional **Open in editor** link template for the Repository panel, such as `idea://open?file={path}&line={line}` or `vscode://file/{path}:{line}`; must contain `{path}` and use the `idea:`, `vscode:`, `vscode-insiders:`, `cursor:`, or `zed:` scheme |
| `COPILOT_WEB_TERMINAL_MAX` | `8` | Maximum number of interactive terminals open at once (1–32) |

To read aloud with Google Cloud, enable the Vertex AI API
(`aiplatform.googleapis.com`) on a Google Cloud project and link that project to an
eligible paid billing account. Google returns a 403 for unlinked projects and
ineligible accounts, including Free Trial accounts. Create a Google Cloud API key
bound to a service account with only the Vertex AI User role
(`roles/aiplatform.user`), restrict the key to the Vertex AI API, and export
`PROJECT_ID` and `API_SECRET_KEY` (in `~/.zshenv` for the `cpw` LaunchAgent). Each
reading sends at most 20,000 bytes of selected text to Gemini 3.8 Flash-Lite TTS.
Google Cloud bills for input text and generated audio, and Google's terms apply to
that data.

Session deletion is confirmation-protected in the browser. ACP deletion is
preferred when advertised; otherwise the backend uses Copilot CLI's native
session manager APIs without hiding sessions locally.

## Development checks

```shell
npm run check
npm run build
npm test
```
