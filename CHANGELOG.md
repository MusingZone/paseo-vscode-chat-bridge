# Changelog

All notable changes to **VS Code Chat Bridge** are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.8] - 2026-12-22

### Fixed
- **Mobile file search remains above the keyboard:** Chat attachment sheets now measure their overlay and soft-keyboard height, move the panel above the keyboard, and keep the same IME-safe search node available in cold, loading, and no-match states. Tight keyboard layouts remove non-essential sheet chrome while retaining search and the independently scrollable results; outside taps dismiss the keyboard first, and Android Back follows the same keyboard-before-drawer order.
- **Landscape gives the conversation more room:** The split chat list is reduced to one search/action row; filters, Usage, Settings, and Refresh move into a single 44 px overflow entry. The original 360 px list and 1 px separator remain, while the host screen title is reduced to an invisible zero-width placeholder so duplicate product text does not consume visual emphasis.
- **Recent models are shortcuts, not replacements:** A recently used model remains in its normal provider/category group at the catalog's original order while also appearing in the Recent group for quick access. New Chat and follow-up pickers use distinct keys/test identifiers for each occurrence, so both entries remain stable and selectable.

## [0.9.7] - 2026-12-22

### Fixed
- **Chat-file search no longer unmounts the keyboard:** The drawer's IME-safe search field stays mounted from cold loading through empty results and server refreshes. Clear now operates on the existing input and refocuses it in place, autocorrection is disabled for filenames/extensions, and current-session search keeps keyboard focus while typing.
- **Landscape list chrome is genuinely compact:** Mobile landscape split lists now use a dedicated two-row sidebar header—search plus icon actions, then filters—without the full-screen title/status/action block. The search clear action remains 44 px, while the original 360 px list and 1 px separator remain visually unchanged.
- **Short file searches are precise:** `md`, `read`, `html`, and `image` now match extensions/word prefixes/aliases without scattered-letter or `tsx.cmd` false positives. Matching transcript and filtered ACP references receive independent priority before reference caps, so a valid scoped file is not dropped after 512 unrelated paths.

## [0.9.6] - 2026-12-22

### Fixed
- **Landscape appearance now matches the original wide master-detail layout:** Landscape chat views use the original wide list/detail control styling with a 360 px list and normal separator instead of forcing compact phone chrome and adding a permanent 48 px rail. Collapse/expand lives in the detail header, remains available at 44 px, keeps its preference across rotation, and preserves the mounted chat plus open file-preview state.
- **Chat file search now searches the complete scoped index:** The attachment/file drawer sends debounced search terms with the current session/chat to the server before the 200-item display cap, so extension searches such as `html` find older or non-initial references. Short terms require contiguous matches and extension aliases are indexed, avoiding unrelated h…t…m…l path false positives. The UI shows scoped search progress and an explicit no-match state.

## [0.9.5] - 2026-12-22

### Fixed
- **Mobile file previews stay useful and truthful:** Removed the phone-only dead end that launched a local HTML file in the **PC's** default browser, so the extra row no longer appears. File images are now signature-checked, HEIC/HEIF-aware, and normalized on the PC when large or mobile-incompatible; the final data-URL payload stays within 2 MiB. Chat links and PC Files share the same reader, image widths are measured from the real preview viewport to avoid zero-width RN Web/Flexbox loops, decode errors show a visible retry path instead of a blank panel, and ordinary image previews can enter immersive reading.
- **Old idle chats no longer jump upward on host metadata churn:** VS Code can advance a session's `modifiedAt` for background `resume`, `shutdown`, managed-plugin, read-state, or Pin maintenance even when no user turn happened. Paseo now separates that synchronization revision from `contentActivityAt`, which is bounded-scan-derived from the latest real user/assistant/turn-end event. Needs-input and running rows keep priority, while ordinary rows use actual conversation recency; row age labels use the same timestamp.
- **Chat and PC Files no longer hide valid model outputs:** The global catalog now includes non-archived sessions (instead of accidentally requesting **only archived** sessions), scans active session identities, and indexes bounded SDK transcript tails for changed paths and message/tool/edit references. Chat drawers search locally, render 50 items at a time (up to 200 discovered), and no longer stop after the 24th reference. PC Files can return 500 recent search results while rendering 80 at a time; server-side search runs before the display cap so an older or deeply referenced HTML/report/source file remains findable. Cold discovery is cached by transcript signature, search skips unrelated transcript tails, repeated file stats are deduplicated, and exact search avoids AHP detail probes.
- **Mobile reading survives rotation and successful follow-ups update in place:** iOS/Android now preserve the same chat/detail component while the outer shell changes between portrait single-screen and landscape master-detail, so HTML/image previews resize without closing or re-fetching and the selected reading mode remains intact. The HTML mode control shares the file-path row instead of consuming another metadata line. Accepted turn sends establish a fresh authoritative watch, foreground resume revalidates the mounted chat, and deferred snapshots are released after a bounded 240 ms scroll quiet period even if iOS/Web drops the final scroll-end event. Plugin operation notices use one narrow, below-navigation, non-intercepting layer across chats, files, settings, attachments, and usage instead of a host toast over Back/List controls.
- **Landscape master-detail returns with a collapsible list:** Native iOS/Android portrait keeps the single-screen chat navigation, while landscape defaults to a left conversation list and selected detail on the right. A 44 px rail collapses/restores the list and keeps its choice across orientation changes. The detail pane receives its actual available width, so headers and model pickers remain compact instead of measuring against the full phone width, and the same React instance preserves reading position, drafts, file-preview mode, and open HTML/image state.
- **All provider model catalogs refresh visibly and automatically:** Opening New Chat/follow-up model pickers reconnects to Agent Host, foreground resume refreshes with a one-minute cooldown, and mounted model/settings queries perform a 24-hour backstop refresh. The server reports all advertised provider entries plus sync time and policy-hidden counts, rather than presenting stale UI state as a current catalog. Newly advertised entries are recognized immediately and, when a `blockedModels` rule matches, shown read-only as policy-hidden; they never become selectable or sendable.

## [0.9.4] - 2026-12-21

### Changed
- **README and registry media now match their language:** English docs and the plugin manifest use dedicated `.en.png` renders, while the Chinese README keeps Chinese screenshots and a localized architecture SVG. The screenshot generator renders both locales, fails the English run if any CJK text remains, re-measures multiline controls, and can run a Playwright layout audit that rejects text/control overflow and off-canvas compact metadata. Package contents and README image references are covered by a toolchain regression test.
- **Search results now read like standard email/chat search:** Prompt matches use an unlabelled body snippet beneath the conversation title instead of a role-like “提问 ·” prefix, and the search field/status copy consistently says “消息内容” rather than treating the user's message as a question.

### Fixed
- **Mark Unread no longer bounces back to Read while the chat is open:** Explicit unread intent is now sticky for the current conversation revision across the immediate VS Code `isRead:true` echo, list/detail watcher snapshots, long-press actions, and split-view updates. A genuinely newer session revision or an explicit mark-read still takes authority, and reopening the chat continues to auto-mark it read.

## [0.9.3] - 2026-12-21

### Added
- **Chat list search understands prompts, not only labels:** The search box now combines immediate title/folder/model/ID filtering with ranked fuzzy matches from sent user messages and concise standard result snippets. A 256 KiB incremental JSONL scanner extracts only `user.message` records, resumes from persisted offsets, skips oversized non-user lines, maintains an in-memory n-gram posting index, and stores per-session cache files under local application state; live text/tool deltas never trigger a full list scan.

### Fixed
- **Desktop typing, IME composition, and Shift+Enter survive live refreshes and reconnects:** Inputs stay as the same uncontrolled RN Web node with stable callbacks instead of a focus-freezing wrapper. Old accepted-send clears are ownership-bound to the exact mounted composer cycle, so they cannot close an editor after focus/composition starts; multiline inputs explicitly keep `blurOnSubmit=false` / newline submit behavior and consume Enter-key bubbling. Sub-second stream/RPC disconnects are visually coalesced, and the server silently performs one 250 ms fast recovery before reporting a real outage.
- **Accepted state snapshots still reconcile immediately:** Status, queue, input-request, error, fallback, completion, and navigation transitions bypass the live-output deferral so confirmations and draft-clears cannot lag behind typing protection.
- **Session attention polling no longer blocks the plugin event loop:** The 5-second foreground “needs input” check reuses the long-lived AHP attention watcher cache instead of repeatedly enumerating every session and probing running chats, avoiding 1–3 second `sessions.list` stalls and reconnect churn.
- **Styled HTML and its links work on desktop and mobile:** Desktop web previews now use a direct sandboxed iframe, avoiding Paseo HtmlFrame's 50 ms duplicate-load/ready race that blanked large documents. Authored inline CSS is preserved, original page scripts are inert in the sandbox while local/external links are bridged back to the preview or system browser, and **Open in browser** preserves the untouched interactive document. Mobile retains the host HtmlFrame when available, with Reading/Source fallbacks and the 1 MiB preview cap.

## [0.9.2] - 2026-12-20

### Fixed
- **Fast loading for high-volume multi-chat sessions:** Chat detail no longer scans PC files or the full model/folder catalog on first open. The input-attention watcher ignores ordinary stream/tool noise, while mounted list refreshes are bounded for progress events. Long tool histories now use a compact initial frame, paged tool rows, on-demand full parameters, and granular `progressive-v2` turn/tool patches, so one chat with hundreds of tool calls no longer retransmits the entire turn for every update.
- **Chat search and peer-tab navigation:** In-chat search now shows the current result index and offers Previous/Next actions that scroll to the matching turn, including full tool details restored on demand. The horizontal peer-chat tab strip preserves its position when the header collapses or expands again after Return-to-Top.
- **Reading position survives native leave/re-entry:** Native iOS/Android layout teardown echoes at `y=0` no longer overwrite the last genuine scroll position. Search navigation is inactive while search is closed or its match set is unchanged, so manual downward scrolling cannot be snapped back to the first match.
- **Accepted follow-up messages no longer return as restored drafts:** Follow-up submissions now track per-request acceptance and clear fences across unmount/remount, peer/stage chat switches, queue snapshots arriving before or after the RPC receipt, stale `vsc.chat-draft.get` responses, and delayed debounced draft saves with bounded CAS conflict recovery. Newer edits, remote drafts, and rejected or unconfirmed submissions remain preserved. If the origin of identical saved text cannot be established, the draft is preserved rather than cleared automatically.

## [0.9.1] - 2026-12-18

### Fixed
- **Mounted chats refresh after accepted actions:** Answers, follow-up sends, tool decisions, stop/release actions, and pending-message removals now wake the existing chat watch even when Agent Host omits a cross-connection action echo. Accepted submissions also release stale momentum/input-selection deferral so new output appears without leaving and reopening the chat.

## [0.9.0] - 2026-12-15

### Added
- **PC Files and chat file drawers:** Added a localized **PC Files / 电脑文件** screen to the sidebar and Command Center, with fuzzy recent-file search, pasted/typed drive, `~`, `%ENV%`, `file:///`, and UNC paths, pinned and recently opened files, VS Code session output grouping, version folding, quick roots, and paginated breadcrumb directory browsing. Chat detail now has a compact attachment-count chip and bottom sheet for that chat's outputs/references. A shared full-screen reader supports `HtmlFrame` “Original” rendering when the installed Paseo runtime provides it, otherwise safely falls back to the existing HTML-to-Markdown reader, and also keeps Reading/Source, line numbers, image zoom, refresh, pin, and source-chat navigation. Global read-only RPCs deliberately allow any readable local/UNC path while rejecting Windows device namespaces, bounding slow/large operations, and requiring an explicit interstitial before fetching credential-looking file content; the existing scoped `vsc.file.preview` policy is unchanged.
- **Truthful turn progress:** Running replies show an absolute elapsed clock like `Working 8m 19s`. AHP's `chat/usage` contains final usage for a completed model call, not incremental tokens while that call streams, so any `65 tk/s` value is explicitly labeled **最近调用** and is computed exactly like VS Code from that call's matching `vscode.modelCall.outputTokens / durationMs`. It never substitutes aggregate turn totals or character counts. Disconnects/read-only fallbacks freeze progress, missing throughput says `待调用完成`, input waits avoid an ambiguous elapsed value, and completion stops the timer.

### Fixed
- **Readable original HTML in dark themes:** Use a light default document canvas without overriding the HTML's own styles. Keep the low-frequency Original/Reading/Source choices in a compact, localized mode menu; preserve the selected mode when switching file versions.
- **PC Files immersive reading:** Add a full-screen reading control for file previews, hiding reader chrome while keeping an always-available exit outside the scrollable document.

## [0.8.4] - 2026-12-13

### Fixed
- **Host-scoped reconnect evidence survives remounts:** Start VS Code now uses a host-scoped outage window kept outside the list component, so component navigation, manual subscription restarts, and transport `error`/`closed` states continue the same failure count instead of resetting it. Successful snapshots reset only the current host. The server's authoritative attempt remains the fast path.
- **Preview survives plugin reload and a cold first open:** The byte-bounded latest-reply projection is now persisted in private local bridge state after an authoritative snapshot. A process-restart miss can recover only the target session's exact SDK tail (at most 16 MiB) before Agent Host restore; the live catalog must still match host/session/chat identity, and stale or invalid entries are discarded.
- **iOS linked-final-answer selection:** Paragraphs that contain file or external links no longer downgrade to whole-paragraph `Text selectable`. Their body remains a range-selectable read-only UITextView, while exact 44px file/link actions render immediately beside the paragraph and retain direct tap behavior.

## [0.8.3] - 2026-12-12

### Fixed
- **Remount-safe VS Code launch threshold:** The phone now uses Agent Host's authoritative retry attempt as well as the client outage count, so “启动 VS Code” appears after seven failed reconnects even when the list subscription or component state was rebuilt mid-outage. A successful snapshot hides it again.

## [0.8.2] - 2026-12-12

### Changed
- **Faster chat entry:** Show a small read-only reply preview while VS Code synchronizes the conversation. Recent views can reuse a memory-only preview after the host confirms the same chat and revision. Once the live catalog validates the target chat, session and chat restoration overlap instead of waiting in series; a racing chat rejection safely retries after the session is ready. Negotiated clients then receive changed turns instead of repeatedly transferring unchanged history.
- **Refined mobile loading card:** Opening state now uses a top-aligned, left-reading hierarchy with a compact status line, lightweight visual skeleton, clearly labeled prompt/reply sections, and a reconnect action only when recovery is slow. It keeps raw text rendering and does not add animations, Markdown parsing, or extra network reads.

### Fixed
- **Safe progressive recovery:** Sequence gaps retain the last readable view but immediately disable send, stop, pending removal, read state, rename, pin, and archive actions until a fresh sequenced baseline arrives.
- **Accidental launch guard:** “启动 VS Code” stays hidden during the initial reconnect attempts and appears only after seven connection failures in the current broken-connection period. A successful snapshot hides it again.

## [0.8.1] - 2026-12-12

### Changed
- **Model selection:** Read VS Code's model visibility and saved chat configuration without writing its databases; group visible models by recent use, host category, and custom provider. Remember each model's accepted tier while preserving existing conversations and restored drafts. Interleave bridge usage with models from recently active VS Code chats and fall back to the older untimestamped native list; chat activity is only an approximation of model-use time. Fold matching standalone Copilot routing-tier entries into a visible router's tier selector and recency ranking without migrating existing selections or CLI model IDs.
- **Conditional promotion details:** The turn footer opens compact descriptions of published Fusion, MAI Code 2/Flash, and Gemini 3.8 Flash offers when model, provider, usage, and verified dates support them. The badge does not assert account eligibility or stacking and never applies another discount to host-reported credits.
- **Compact feedback:** Editing a queued message collapses its list, and successful sends use a shorter notification. Fusion keeps its selected route and credits on the footer; the concrete routed model is in the details.

### Fixed
- **Reliable confirmed session deletion:** Supersedes the v0.8.0 companion handoff below: AHP 1.2 exposes `disposeSession`, so confirmed deletion no longer depends on the Agents companion or a desktop dialog. The bridge checks the exact session and its chats, refuses active or unverified state, and verifies the host list; uncertain outcomes require inspection before retry. The host may also clean an associated isolated worktree. The check and delete are not atomic. Long-press tiles now keep their labels on one line.
- **Fusion follow-up inheritance:** Keep the requested model and tier separate from actual routed usage across snapshots, streaming, resync, queue, steer, and follow-up sends. Newer native VS Code selections no longer lose to a stale bridge cache; existing explicit drafts remain intact.
- **Steering model safety:** Steer injects into the current turn and cannot change its model or tier. A mismatched or unconfirmed running selection is rejected before dispatch, with the draft preserved; a queued next turn may select a different model. AHP does not provide an atomic check-and-dispatch, so an intervening host turn change can still race the check.
- **Restored provenance and mixed-model credits:** Reconcile rewritten historical turn IDs only against a complete, unambiguous chat snapshot with matching prompt hash and time. A multi-model turn labels reported credits as a turn total, not a single model's charge; missing credits remain unknown. Chat-list fallback model labels are explicitly marked as the last stored selection.
- **Question-answer keyboard visibility:** Temporarily hide, but do not unmount, the follow-up composer while answering on a soft keyboard; measure and reveal the focused answer after keyboard, layout, and multiline changes, without scrolling during text selection or a user gesture.
- **Safe VS Code UI state reads:** Read model preferences and native pins from temporary SQLite snapshots, including WAL, instead of locking the live rollback-journal database. Busy or failed model reads retain last known preferences with a warning.
- **Reconnect and workspace isolation:** Skip missing named pipes even if a stale endpoint PID appears alive, restore the Windows phone-side VS Code launch action, and create folder chats with `isolation: folder` instead of an implicit worktree. Visible standalone router tiers remain selectable when their parent is hidden.

## [0.8.0] - 2026-12-11

### Added
- **Native conversation-delete handoff:** Chat-list long-press now offers a confirmed Delete action through the VS Code Agents companion. AHP 1.2 still has no silent delete mutation, so Paseo truthfully reports that it opened VS Code's final native confirmation instead of claiming deletion completed on the phone.

### Changed
- **Leaner chat actions and safer restored drafts:** Removed the redundant “Open conversation” long-press tile. Restored New Chat drafts now show an information-only banner, with destructive clearing moved behind the top-right overflow confirmation.
- **Visible reasoning tiers:** Conversation and turn headers now show the model's resolved thinking tier, including a bridge-recorded request tier when Agent Host does not echo it back.

### Fixed
- **Keyboard-aware multiline visibility:** New Chat keeps its header outside `KeyboardAvoidingView` and scrolls the focused prompt into a measured comfort region; Chat Detail keeps recent output visible when the keyboard changes height while avoiding transcript jumps on each inner caret movement.
- **Cancelled turns retain process output:** Terminal authoritative resyncs now preserve richer assistant/reasoning/tool data from cancelled, completed, or failed live turns instead of replacing it with a temporarily empty or truncated host snapshot.
- **Thinking-tier inheritance survives host turn remaps:** Sent model/tier provenance is correlated by exact turn ID, prompt hash, or a bounded one-use timestamp fallback, so New Chat and follow-up/steer/queue/edit selections keep their tier even when VS Code rewrites the turn ID or omits the config on reload. Copilot Auto/Fusion's native `tier` / `autoTier` schema is handled alongside ordinary `thinkingLevel` / `reasoningEffort`.

## [0.7.0] - 2026-12-10

### Added
- **Phone uploads and file attachments:** The composer's **添加附件** picker now has two sources: **手机上传** (files the phone already sent through any Paseo agent chat, read from the daemon's `uploads/upload_*` inbox, newest first) and **工作区** (images plus PDF/Office/text/table/archive/media documents). Up to six attachments per message; images ≤ 5 MiB go to the model as image blobs (max four), everything else is passed as a path reference the agent reads with its own tools. The phone only holds references and a small thumbnail; the server re-validates realpath containment, inbox structure, size, and image signatures at send time.
- **PC-side photo compression:** Photos above 1.5 MiB or 2048 px (and HEIC) are re-encoded on the PC to a 2048 px JPEG (quality 85, all eight EXIF orientations applied, including mirrored ones) right before sending, using the built-in Windows imaging stack in a hidden, time-limited process. The original is kept when compression fails or would not help; GIFs are sent untouched.

### Fixed
- **No phantom blank tail after intermediate output:** iOS read-only text measurement now allows at most a two-line native correction. A stale `contentSize` emitted while an “中间过程” block is truncated to make room for the final result can no longer preserve a long invisible tail of extra `UITextView` height.
- **Compact per-turn usage footer:** Token input/output counts are no longer permanently printed under every reply. The visible one-line footer keeps model/known tier, credits, cache ratio, call count, and the answer's completion clock (`完成 HH:mm`); desktop hover or phone tap on the inline info button reveals exact token details in a compact popover. Unknown thinking tiers are omitted instead of printing `档位未公开`.
- **Compact, complete model footer names:** Per-turn footer identity now uses the complete short model leaf (for example, a custom endpoint's final model ID rather than its provider path) instead of competing with credits/cache metrics. Detailed cost/cache data remains inside the info popover. **Intermediate process spacing** is separately densified by removing paragraph-only blank rows, while final replies retain normal Markdown spacing.
- **Truthful model execution provenance:** The bridge now preserves the explicit model requested for each sent turn separately from the actual AHP usage/response model. If a custom model selection is accepted by Agent Host but a same-turn SDK configuration refresh silently resumes the Copilot session on another model, the turn card and footer show a visible requested-vs-actual warning instead of presenting the fallback as the selected model. Router models such as Auto remain exempt because concrete backend resolution is intentional.
- **Stable long-chat touch scrolling:** iOS read-only output now yields pan responder ownership until a real range selection starts, native text-height measurements are coalesced and settle once, and drag → momentum → end stays one user-owned gesture. Streaming/“中间过程” blocks preserve append-only geometry and ignore measurement feedback while the parent or nested scroll is active, preventing blank rows from appearing or moving the page. First `0`-turn subscription snapshots show a bounded loading state instead of flashing a false “empty chat,” while real empty chats still settle normally. Scroll-driven header collapse no longer keeps issuing frame-by-frame offsets after the user moves the page, while explicit return-to-top remains animated.
- **Unified Intel usage semantics:** Copilot freshness now follows the portal's Pacific business date, so a locally refreshed 12/09 bill is not mislabeled “one day late” just after Shanghai midnight. Gemini separates the two incompatible meters: CLI proves weekly execution-limit exhaustion/reset, while Tokens contributes only a 7-day PT estimated cost; the old `$50` dollar progress bar and “daily pace” prominence are removed. Team leads with Copa actual Copilot spend per contributor, keeps Tokens as an explicitly labeled multi-tool budget ledger, drops redundant `+1/+2` parentheses, and exposes amount/people provenance without mixing it into the Copilot cap.
- **Self-consistent mobile selection and Gemini quota state:** iOS range selection now spans mixed headings, paragraphs, lists, and blockquotes in one native selection surface instead of only blank-line-separated paragraphs; linked lines remain intentional tap boundaries. The service removes portal-derived personal-cycle estimates and keeps the CLI limit error's local reset time distinct from Tokens dollar estimates. Team no longer presents Tokens monthly Gemini cost as a comparable current per-person figure, and the follow-up composer keeps an intrinsic-width, clipped model chip whose Chevron stays inside the border.
- **Mobile text selection across paragraphs:** Adjacent ordinary Markdown paragraphs now share one iOS `UITextView`-backed selection surface, so users can begin a range in one paragraph and extend it through the next ones. Starting a native handle drag no longer collapses the active selection on plugin-side `onPressIn`, and chat-row swipe responders no longer capture child gestures before native text/long-press handling gets a chance.
- **Observed Antigravity reset time from the CLI:** When `agy` reports an individual weekly usage-limit rejection with `resets in …`, the bridge converts that relative countdown using the run's `finished_at`, validates and expires it, and shows the absolute local/Pacific reset time at the top of the Gemini card. The source is explicitly labeled as a local CLI observation rather than the Tokens API; `/usage` currently exposes remaining fractions but no reset timestamp.
- **Reliable mobile draft reads & truthful diagnostics:** Replaced unmanaged TanStack Query draft GET refetches (`refetchOnWindowFocus` / `refetchOnReconnect` with `retry: false`) with an epoch-guarded draft loader across both follow-up (`ChatDetail`) and new-chat (`NewChatComposer`) composers. Transient mobile relay, WebSocket, timeout, and plugin-reload errors now perform bounded automatic retry before surfacing, are labeled accurately as connection interruptions rather than false local-storage failures, and clear automatically on live stream reconnect, foreground resume, authoritative GET confirmation, or successful save. Late-settling older GET failures and cross-session switches are strictly isolated; server draft storage now retries transient Windows file locks (`EBUSY`/`EPERM`/`EACCES`), strips UTF-8 BOMs, and normalizes nested `inputDrafts` while staying fail-closed on genuinely corrupted or truncated files.
- **Current Antigravity weekly cap support:** The Intel usage helper now understands Tokens' current USD-based quota schema (`quotaUsd`, `last7Usd`, `last7Share`, `dailyPaceUsd`, 28-day history) instead of producing an empty 100% window from the removed `usedShare` field. The Gemini card shows the Pacific-time 6-full-days-plus-today estimate window, amount/cap, daily pace, and recent daily spend without deriving a fake personal reset from date-granularity history; a real CLI limit error can replace the stale rolling balance with the authoritative exhausted state and one local reset time.
- **Honest upstream usage cutoffs and Copa team rollups:** Available `card_file` data is no longer visually conflated with a genuinely expired local cache. When a portal only returns a prior business date, the card now shows an amber “upstream late by N days” badge while retaining the successful local refresh time. Cards lead with GitHub Copilot and Gemini, then Team; Tokens remains the budget/reporting-line source while privacy-safe Copa department aggregates (current month, ≥4 contributors) supply Copilot actual spend per person. Team source cutoffs are secondary notes rather than prominent fact rows.
- **Reliable, compact usage refresh:** Portal helpers now get a bounded 120-second lifetime, external refresh-lock waits are recognized long enough for the real helper, and retryable portal requests no longer force an all-or-nothing stale snapshot. Successful quota cards continue to update when a different card is partial, while the Usage screen keeps “syncing / retry / refreshed” in the existing top-right button instead of flashing a separate automatic-sync row.
- **File preview no longer lives in a pull-down sheet:** On phones the SDK `Modal` is a bottom sheet (65%/90% snaps, pan-down-to-close) whose pan gesture competed with the preview's own scroll, so vertical drags stopped mid-way and an accidental downward swipe shrank or closed the preview. Plugins cannot configure that sheet, so previews now open as a full-screen page over the chat with a title bar and close button (Android Back still closes it first), restoring native continuous scrolling and bounce.
- **Fast, uninterrupted file previews:** Document previews and very long chat messages now keep per-line native selectable views only for paragraphs that contain file links, so a large HTML/Markdown file no longer mounts hundreds of `UITextView`s (multi-second open delay and vertical drags stopping mid-way). The source view renders as one selectable block with a line-number gutter.
- **Direct file-link taps on iOS:** Links inside read-only output open the preview on the first tap again; iOS `TextInput` had silently dropped nested pressable children. The redundant per-block precision-select and Copy Section/Copy Table buttons were removed in favour of native long-press selection.
- **True partial-text selection on iOS:** Read-only output now uses `UITextView`-backed range selection instead of React Native `Text selectable`, whose iOS copy menu copies the whole paragraph. Model prose, small metadata, tool/question details, delegated progress, Markdown/HTML/file previews, recovered drafts, and option descriptions can all be long-pressed and dragged to select only part of the text. Lines that contain links stay directly tappable so navigation does not need a separate chip.

## [0.6.1] - 2026-12-06

### Changed
- **Richer per-turn usage footer:** Each response footer now shows the actual model and reasoning tier (including default/explicit provenance or an honest host-unexposed label), plus cache-read share and multi-call model count when available. The existing credits, token, and duration fields remain compact in a second line.
- **Reliable stale-cache refresh:** `card_file` freshness now uses the helper snapshot's `generatedAt`, while upstream `observedAt` remains a visible business-data cutoff. Long-running helpers continue through background polling for their full 30-second lifetime, and concurrent-helper exit code `75` is treated as busy rather than a false success.
- **Leaner conversation actions:** Removed the redundant Copy Session ID row from the chat-list long-press sheet; archive/restore and historical-error acknowledgement remain available.

### Fixed
- **Copyable rich model output:** Safely representable Markdown now renders as native selectable text, including small list/quote/metadata lines. Static questions, tool details, delegated progress, errors, and risk text are selectable; complex host Markdown exposes Copy Section and GFM tables expose Copy Table. Existing copy controls for whole replies, prompts, code blocks, drafts, and raw Markdown remain intact.
- **Unified implicit-worktree guard:** Paseo workspace hints, restored New Chat drafts, the Tap UI/server path, and `vsc new` now all remap linked Git worktrees to the corresponding primary checkout by default. Only an explicit worktree selection or CLI `--allow-worktree` preserves an isolated checkout.
- **Reliable waiting-input pushes:** A single in-process input-attention subscription remains active inside the Paseo daemon regardless of which plugin screen is open. Fresh waiting states, reconnect gaps, and stage-chat input use the delivery-aware push path; waiting-input notifications are no longer coupled to the `notifyOnStall` switch or suppressed merely because an initial subscription opened.

## [0.6.0] - 2026-12-06

### Added
- **Bidirectional VS Code Agents pin sync:** Added an Agents-window companion extension (`vscode-pin-bridge/`) that invokes the native Sessions pin/unpin commands. Paseo Star now updates native VS Code pin state when the companion is installed/enabled, while native Agents pin changes flow back through the profile's read-only pin store; unresponsive companion requests retain an explicitly labeled local fallback.
- **Workspace image attachments:** New-chat and follow-up composers support up to four real-path- and signature-validated PNG/JPG/WebP/GIF/BMP files at 2 MiB each, with workspace search, selected-image chips, and retry/error handling.
- **Immersive file reading:** Markdown, HTML, and image previews can enter a full-screen reader; images now support 5x zoom and 2 MiB payloads.

### Changed
- **Starred library UX:** Reframed pinning as “Star”, added a primary Starred filter and compact row marker, but kept the All list in normal recency order instead of reserving a separate pinned group. Archive remains behind Settings, and ordinary row actions live in the complete long-press sheet. Horizontal swipes avoid the native system-edge zone and spring back reliably.
- **Product defaults and worktree safety:** New chats prefer MAI Code 2 / max, follow-ups inherit per-conversation model/tier, and implicit linked worktrees resolve to the primary checkout unless explicitly allowed.
- **More appropriate action flow:** New Chat always shows a concise overview before the final create action, Queue and “Queue modification” dispatch on one tap, and normal follow-up Send alone keeps the negotiated same-button second tap under `high_risk_only`. Steer, stop, overwrite, delete, and other high-risk/destructive actions remain explicitly confirmed.
- **Compact attachment composer:** The image-format/size explanation moves into the picker modal and accessibility label instead of occupying a permanent row below the add button.
- **Mail-style conversation actions:** Long-press now presents common actions as a compact grid and groups lower-priority archive/acknowledge rows. The rename field is deferred until Rename is selected.
- **Input attention:** A chat transitioning to needs-input now triggers the shared deduplicated phone push path and an in-app switch prompt even while another screen/chat is active.
- **Clear process/result separation:** When a turn contains assistant output before a later tool call plus a post-tool result, Paseo renders the earlier text in a muted “中间过程” card and introduces the “最终结果” with a labeled divider. Ordinary single-stage replies keep the existing compact layout, while copy/quote uses only the final result.

### Fixed
- **Quieter completed-question draft recovery:** Saved question answers remain recoverable but no longer create list badges, auto-open the follow-up composer, or occupy a persistent docked banner. The detail More menu now exposes explicit review/copy/delete, while auto-after-edit pending recovery notices are dismissed when the user leaves the chat.
- **Artifact previews:** All nested tool `filePaths[]` references survive normalization and transport, with duplicate primary-file chips removed so generated files remain tappable without false “missing” references.
- **Cursor-edge scrolling:** Collapsed or overflowing multiline composers nudge their enclosing page in both directions when the caret reaches a clipped edge, without disrupting IME or active text selection.
- **Usage refresh transparency:** Manual refresh now stays visibly busy through asynchronous continuation, then reports “updated”, “unchanged”, “still stale”, or failure in the header; card-file sources expose refreshing/failed state so old data is not summarized as a completed refresh.

## [0.5.0] - 2026-12-04

### Added
- **Session metadata parity:** Paseo and the standalone CLI can now rename, archive, restore, pin, and copy native VS Code session links. Rename/archive use AHP `session/titleChanged` and `session/isArchivedChanged`, while archived chats move into a dedicated list filter and archive marks all interactive chats read first.
- **Pinned session ordering and VS Code pin import:** Locally pinned chats sort before ordinary recents, persist in `ui-state.json`, and import `agentSessions.state.cache` pin markers read-only from VS Code profile storage when that cache has flushed to disk. Mounted list/detail subscriptions also reconcile later cross-process pin-file changes without changing VS Code's database.
- **Touch-first chat row actions:** Long-press reveals compact quick actions; right-swipe toggles read/unread and left-swipe toggles pin without intercepting vertical scrolling.
- **Safe mobile HTML preview (`shared/html-preview.ts`):** Render `.html` files and fenced `html` blocks as inert readable Markdown while removing scripts, styles, iframes, objects, templates, SVG/canvas, and remote image execution.
- **Plugin liveness diagnostics:** Daemon-side handlers log sanitized slow-RPC and event-loop lag timings without recording prompts, paths, tokens, or payloads.

### Changed
- **Pin write boundary:** VS Code Agents owns pin state in its in-memory UI storage and AHP 1.2 exposes no pin mutation, so Paseo pin/unpin remains local and is labeled honestly rather than writing `state.vscdb` behind the running editor.
- **Compact overflow actions:** The chat `⋯` menu now mounts immediately (no height/opacity animation), keeps common session actions in a compact primary row, and folds secondary tools behind an explicit details toggle.
- **Usage dashboard semantic separation:** Team budget consumption is separated from per-person absolute spend; explanatory denominators, headcounts, prior-month values, and caveats move into the collapsed bottom notes.
- **File preview permissions & defaults:** Markdown opens in Preview by default; explicit taps may authorize one absolute/home/file URL outside the workspace, while sensitive files, external directory enumeration, UNC/device paths, and symlink escapes remain blocked.
- **Push identity and source ordering:** Pushes and UI consistently show `#<shortId>` / approved aliases; richer Intel cards retain explicit order and absorb the matching Paseo Copilot card when valid.

### Fixed
- **Enterprise usage freshness and overflow handling:** Over-100% Antigravity `usedShare` ratios are preserved exactly (the visual bar alone is capped at 100%), cards use real upstream `observedAt` / `placedAsOf` cutoffs for staleness instead of refresh time, and partial portal failures become explicit `partial` cards without pretending a refresh updated stale data.
- **Snapshot schema and relay resilience:** Team explanatory notes can exceed the old 8-item snapshot limit without invalidating every Intel card; retryable relay/draft liveness failures retain the newest in-memory draft, and helper refresh waits remain below Paseo's liveness deadline.
- **Archived activity and helper termination:** Archived sessions can no longer leak into active input-needed prompts. Card-file helpers now record non-zero exits, enforce a 30-second hard lifetime, terminate hung children, and surface visible `partial` or `error` states on later reads instead of silently presenting the previous snapshot as a successful refresh.

## [0.4.0] - 2026-12-02

### Added
- **Local helper snapshot source (`card_file` in `usage-sources.json`):** A script you control can write a snapshot JSON of ready-made cards (quota windows, key facts and ranked `breakdowns` bar lists) for portals that need your own sign-in flow; the plugin only reads the file, starts the configured `refreshCommand` hidden in the background when the snapshot is older than `refreshAfterSeconds`, waits up to `refreshWaitMs` on a manual refresh, and labels snapshots older than `staleAfterSeconds` as stale.
- **Card `order` and `absorbProviders`:** Configured and snapshot cards can be ordered explicitly, and a richer card can replace Paseo's built-in quota card for the same provider while it has data, so each provider appears once with one figure; the built-in card returns whenever the snapshot is unavailable.

### Changed
- **Usage & Allowance dashboard redesign (`client/usage-dashboard.tsx`, `vsc.usage.dashboard`):** Always shows the current calendar month, drops the period selector, source filter and local VS Code session telemetry section (`includeLocalTelemetry: false`), shows a large headline figure with limit and percentage per quota window, lists key facts as a compact label and value list, renders breakdowns as lighter ranked bar lists that highlight your own row, and collapses de-duplicated source notes at the bottom.

### Fixed
- **Cross-platform test stability:** POSIX `file://` URL preview cases and Unix socket paths in the plugin tests no longer fail on Linux and macOS runners.

## [0.3.0] - 2026-12-02

### Added
- **Interactive workspace-scoped file preview (`shared/file-links.ts`, `server/file-preview.ts`, `client/file-preview-modal.tsx`, `vsc.file.preview`):** Tappable local file links and mentions across assistant Markdown, user prompts, tool-call chips, and pending input requests open a read-only preview modal (Markdown/line-numbered Source view with `#L` line highlighting, bounded directory browsing, explicit-tap raster image preview, and copy/quote/insert-to-composer actions), enforcing workspace or exact session-referenced scope while blocking sensitive files, symlink escapes, UNC shares, and Windows device paths.
- **Progressive Usage & Allowance Dashboard (`server/usage-dashboard.ts`, `client/usage-dashboard.tsx`, `vsc.usage.dashboard`, `configured-api-budgets`):** Dedicated Paseo screen, sidebar entry, workspace panel, Command Center actions, and chat-list header jump displaying Paseo provider quotas, optional user-configured local API key budgets and external quota probes (`usage-sources.json`, with OS CA certificate support), and local VS Code session/model/workspace telemetry. Runs strictly on open or manual refresh with zero background pollers, progressive cold-start loading and stale-cache labeling (never presenting stale data as fresh or fabricating missing totals), honest status classification (`available`, `loading`, `stale`, `empty`, `expired_auth`, `sso_required`, `permission_denied`, `offline`, `unavailable`, `error`), and Paseo `registerUsageSource` integration for configured LiteLLM-compatible key budgets.
- **Native Paseo Settings screen (`client/settings-screen.tsx`, `vsc.settings.get` / `vsc.settings.save`):** Manage new-chat default model & reasoning tier, `blockedModels` rules, and notification toggles (`notifyOnStall`, `notifyOnComplete`, `enablePaseoDesktopNotifications`) directly inside Paseo (**Settings → VS Code Chat Bridge** / **设置 → VS Code 对话设置**), backed by the same machine-local `config.json` as `vsc config` without exposing or altering `pushScript`.
- **Session read/unread controls (`vsc.session.set-read`, `vsc read` / `vsc unread`, `vsc ls --unread`):** Added an `Unread (N)` (`未读 (N)`) filter chip, unread row indicators and badges, quick & long-press list toggles, and detail-view read/unread toggles (in `⋯` on compact mobile and inline on desktop), syncing bidirectionally with VS Code's AHP `IsRead` state (`chat/isReadChanged` and `session/isReadChanged`) with offline/fallback persistence in `ui-state.json`.
- **Opt-in final-answer completion push & privacy-safe push aliases (`notifyOnComplete`, `sessionAliases`):** Optional `notifyOnComplete` toggle sends a single deduplicated completion push when a watched prompt's final answer completes while suppressing stage/subagent chats and intermediate pre-wakeup turns (active background work, queued messages, live delegated runs, or active non-archived subchats). Push payloads now use privacy-safe `#<shortId>` labels (or an explicit user-set non-sensitive alias from the detail `⋯` menu / `ui-state.json`) instead of raw conversation titles or workspace paths.
- **Paseo native localization for app navigation & settings (`client/i18n.ts`):** Localized sidebar entries, workspace tabs, Command Center actions, list header controls, and Settings screen via `@getpaseo/plugin`'s `defineTranslations` (**VS Code Chats** / **Usage & Allowance** / **VS Code Chat Bridge** in English Paseo; **VS Code 对话** / **用量与额度** / **VS Code 对话设置** in Chinese Paseo).
- **In-chat reading ergonomics (`client/chat-detail.tsx`, `client/markdown-view.tsx`):** Added one-tap fenced code block copy (**复制代码**), quote reply, copy prompt, in-chat turn search, and expandable tool-call details.
- **Optional Windows silent background-host helper (`tools/vscode-bg-host.ps1`, `tools/Start-VSCodeBgHost.vbs`):** Maintains a hidden tool-window anchor on a dedicated folder so closing all visible desktop VS Code windows on Windows keeps the embedded Agent Host and active chats alive, with elevation/desktop-isolation guards and fail-closed `stop`.

### Changed
- **Ongoing (`进行中`) status precedence (`server/lib/protocol.mjs`, `shared/formatters.ts`, `cli/vsc.mjs`):** Terminal `SessionStatus.Error` states (acknowledged or unacknowledged) are no longer classified as active/ongoing; `vsc ls --active` and the UI's ongoing filter show only genuinely running or needs-input sessions, while acknowledging historical failures never clears active sessions.
- **Scoped model & reasoning-tier defaults & responsive model pickers (`client/composer-model-policy.ts`, `client/chat-detail.tsx`, `client/new-chat-modal.tsx`, `server/lib/commands.mjs`, `server/lib/format.mjs`):** New chats default to the configured `defaultModel` (or live eligible host default) with the model's native default reasoning tier unless explicitly configured; follow-up messages default strictly to the model and reasoning tier last used in that specific conversation (when exposed by VS Code), reset per-turn overrides after accepted sends, surface unavailable/blocked fallbacks explicitly without fabricating unexposed tiers, and constrain responsive model picker layouts cleanly on compact and wide viewports.
- **Low-emphasis follow-up edit recovery (`client/chat-detail.tsx`):** Replaced prominent recovery banners with compact single-line secondary bars (`>= 44px` touch targets), tucking automatic post-edit removal recovery behind `更多…` and preserved-draft switch/discard options behind `草稿选项 ⋯` with two-step discard confirmation.
- **Expanded `.gitignore` hygiene & privacy scanner guards (`.gitignore`, `tools/privacy-scan.mjs`):** Excluded local temporary/backup/env/packaging/archive/verification artifacts (`*.tgz`, `.tmp/`, `tmp/`, `*.tmp`, `*.bak`, `*.orig`, `*.swp`, `.env*`, `.local-*/`, `*.local.*`, `verification/`) from Git tracking and guarded `.local-archive/` in `privacy-scan.mjs`.

### Fixed
- **Desktop web/PC input caret placement, selection & click stability (`client/keyboard-layout.ts`, `client/dismiss-layer.ts`, `client/ime-text-input.tsx`, `client/chat-detail.tsx`, `client/new-chat-modal.tsx`, `client/input-request-panel.tsx`):** Prevented desktop web focus from triggering mobile soft-keyboard layout shifts (`resolveSoftKeyboardActive`), replaced inactive `<Pressable disabled>` wrappers around composers/headers/banners with plain `<View>` (`OverlayDismissRegion`) to eliminate react-native-web `aria-disabled` / `pointer-events: none` interference, and set `userSelect: "text"` on web inputs.
- **Incremental transcript telemetry scanning & rotation safety (`server/lib/store.mjs`):** Replaced sequential SQLite opens and blocking full-file JSONL reads with batched read-only lookups, chunked event-loop-yielding incremental scanning with per-file FIFO mutex serialization, copy-on-write byte cursors, and 64-bit inode/size/mtime rotation detection.
- **Split-view read/unread sync & completion-push edge cases (`client/chat-detail.tsx`, `client/chat-list.tsx`, `server/subscriptions.ts`, `server/health-monitor.ts`, `server/agy-runs.ts`):** Fixed desktop split-view reopen auto-read, cross-pane read sync, rejected auto-read rollback, authoritative vs fallback read-state precedence, `VSC_DISABLE_STALL_PUSH=1` independence for input/completion watchdogs, subchat `InputNeeded` drain pushes, and stale `activeChildRunId` on dead parent delegated runs.

## [0.2.1] - 2026-12-01

### Fixed
- **macOS symlinked-path entry detection (`tools/dev-toolchain.mjs`):** Canonicalize `process.argv[1]` and `import.meta.url` with `fs.realpathSync.native` when checking direct CLI invocation so `tools/dev-toolchain.mjs` runs reliably under symlinked directories such as macOS `/var/folders` -> `/private/var/folders`.

## [0.2.0] - 2026-12-01

### Added
- **Per-chat reading position restoration (`ui-state.json`, `vsc.ui-state.get` / `vsc.ui-state.save`):** First visits open at the latest output at the bottom, while reopening a chat restores its last saved reading offset (including across progressive async layout, chat switches, animated scroll-to-top/bottom, and cold app relaunches) without pulling readers away from history when new output streams in.
- **Remembered composer model & thinking selection:** Explicitly choosing a model or thinking level in either the New Chat or follow-up composer is persisted locally in `ui-state.json` and restored across chats and relaunches, while never silently overriding an existing chat's valid model, falling back cleanly when a model is unavailable or matches local `blockedModels`.
- **Dismissible historical failure emphasis:** Acknowledge ended failed or interrupted turns from the chat list or detail header (persisted in `ui-state.json` across restarts) without deleting history, while new distinct errors and active alerts always remain highlighted.
- **Localized plugin overview (`OVERVIEW.zh-CN.md`) & manifest screenshots:** Declared `images/*.png` in `paseo-plugin.json` `media` and `package.json` `files` to match Paseo plugin registry requirements.
- **Cloud-sync-safe local development toolchain (`tools/dev-toolchain.mjs`, `tools/tsdk/`):** Supports keeping `node_modules` and compiled test JS in an OS-local cache outside cloud-synced folders while preserving standard `npm ci` workflows and VS Code workspace TypeScript IntelliSense.

### Changed
- **Decluttered chat detail header:** Folded low-frequency actions (`预览`/`源码` *Preview*/*Raw*, `阶段` *Stages*, `刷新` *Refresh*, `底部` *Bottom*) into the accessible `⋯` overflow menu on compact mobile headers (and moved Preview/Source into `⋯` across both mobile and desktop), increased header/menu vertical breathing space, prevented compact horizontal metadata truncation, and added a subtle `源码` (*Raw*) indicator when Raw mode is active.
- **Viewport-anchored floating model pickers & safe-area ergonomics (`client/dropdown-layout.ts`):** Moved New Chat and follow-up model pickers into viewport-anchored floating sheets outside outer scroll containers so bottom-scrolled lists reach every model without clipping, clear the Face ID Home Indicator safe area, adapt to compact `320px` and keyboard-open heights with horizontal thinking chips, and close cleanly on selection, outside tap, or Android Back.
- **Mobile UI hardening & list responsiveness:** Collapsed the pending queue by default behind a sticky summary bar, added unified exclusive overlay management (`useExclusiveOverlay`), warm in-session chat list snapshot caching with concurrent health probes and incremental delegated-run scanning, improved keyboard avoidance and multiline IME auto-grow clipping, and hardened draft conflict detection (monotone CAS / `shouldDropStaleDraftGet` / single-GET hydration / server-atomic `replacePending`).

### Fixed
- **Live chat subscription resync debouncing & dedup:** Debounce `vsc.chat.watch` authoritative snapshot resyncs across rapid `< 180 ms` action bursts so high-resolution Linux/macOS timers never overwrite a newer live `chat/inputRequested` state or cancel a pending push retry timer; deduplicate semantically identical snapshots and sync `SessionActiveClientSet` / `SessionActiveClientRemoved` accurately.
- **Cross-platform path & CLI support on macOS and Linux:** Normalize Windows and POSIX workspace paths consistently across `vsc ls`, `vsc folders`, compose folder pickers, and session detail views; set executable mode (`+x`) on CLI/tool entrypoints for `npm link`; and broaden `code`, `paseo`, and `.sh`/`.cmd` push-helper discovery across Windows, macOS, and Linux.
- **Follow-up unavailable-model fallback & multi-frame keyboard shrink anchoring:** Fixed an edge case where an existing chat referencing an unavailable or policy-blocked model could remain selected in the follow-up composer, and merged multi-frame mobile keyboard shrink acknowledgements so opening the keyboard does not snap near-bottom readers away from latest output.

## [0.1.0] - 2026-11-29

### Added
- **Paseo mobile & PC plugin (`vscode-chat-bridge`):** Sidebar entry, full-screen view, workspace tab, and Command Center actions (`VS Code 对话`, *VS Code Chats*) for browsing and streaming live VS Code Copilot chats.
- **Mobile question & tool approval:** Answer `ask_user` prompts (single/multi-select, text, boolean, number, plan review, cancel/decline) and approve or deny tool confirmations from your phone.
- **Safe Markdown preview:** Render headings, lists, fenced code, and GFM tables with Paseo dark/light themes and a one-tap raw source toggle; see [SECURITY.md](SECURITY.md) for sanitization guarantees.
- **New chats, mid-turn steering & draft recovery:** Start chats in any recent folder or without a folder, configure `defaultModel` and optional `blockedModels`, steer or queue messages during active turns with 10-minute undo recovery, and keep unsent drafts across app switches and multi-device conflicts; see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Turn health & optional integrations:** Distinguish active tools, async background shells, and optional structured delegated runs from stuck turns, with optional status-only phone pushes via a user-configured `pushScript` (jumping straight into the target chat on Paseo 0.18+); see [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md).
- **Standalone zero-dependency `vsc` CLI (`cli/vsc.mjs`, `cli/vsc.cmd`):** Terminal and `--json` commands (`ls`, `show`, `tail`, `wait`, `new`, `send`, `queue`, `answer`, `approve`, `deny`, `stop`, `models`, `folders`, `config`, `help`) with CJK-aware narrow terminal layout and read-only storage fallback.
- **Automated tests & privacy checks:** Hermetic plugin and CLI test suites (`npm test`), live protocol contract verifier (`npm run contract`), and CI-enforced repository privacy scanner (`tools/privacy-scan.mjs`).

[Unreleased]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.9.4...HEAD
[0.9.4]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.9.3...v0.9.4
[0.9.3]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.8.4...v0.9.0
[0.8.4]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/compare/50e5bb5...v0.2.0
[0.1.0]: https://github.com/MusingZone/paseo-vscode-chat-bridge/commit/50e5bb5f015a98840aee69662bde01af1f2bd7a2
