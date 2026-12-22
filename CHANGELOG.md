# Changelog

## 0.3.3 (unreleased)

Security fix (FlexFiles security audit, 2026-12-21, M-20):

- **Network and device paths are refused before anything is looked up.** On Windows, a file or
  `save_to` such as `\\server\share\x.pdf`, `//server/share/x.pdf` or `file://server/share/x.pdf`
  made the computer connect to that server while the path was being checked, which can send your
  Windows sign-in (an NTLM hash) to it, even though the path was then refused. A document could
  lead the assistant to name such a path. Now these are refused first, on every platform:
  - device paths (`\\?\…`, `\\.\…`) always;
  - `file://` links that name another computer always (`file:///…` and `file://localhost/…` still work);
  - other network paths unless they are inside an allowed folder on that same share (for example a
    share you listed in `FLEXFILES_ALLOWED_DIRS`).

Security fix (FlexFiles security audit, 2026-12-21, L-24). Changes behaviour:

- **Sending a document request is its own tool, `send_document_request`, marked destructive.**
  `create_document_request` both saved drafts and, with `send: true`, emailed up to 50 people, while
  marked non-destructive, so apps that ask before destructive tools let it run unasked. Now
  `create_document_request` only saves a draft, and `send_document_request` (same arguments, minus
  `send`) creates the request and emails it; apps that confirm destructive tools ask first.
- **`create_document_request` with `send: true` is refused** with a message pointing to
  `send_document_request`, and nothing is created. It isn't quietly turned into a send, which would
  skip that confirmation, nor into a draft, which would leave a second request once the assistant
  sent it properly. `send: false` or leaving it out works as before.
- When FlexFiles can't send a request (plan limits, a past due date) it keeps it as a draft; the
  error now names that draft, so the assistant doesn't make another one by trying again.
- **A result saved locally comes back as its path only.** The answer (`structuredContent`) still
  carried the signed `resultUrl`/`zipUrl` (and their names and expiry) after the file was saved, so
  the assistant, and anything steering it, held a working download link to your document. They are
  now left out once the result is saved; they are still returned with `download: false`, or when
  saving failed.

## 0.3.2 (2026-12-21)

- Results with several files (split, PDF to JPG) offer only the ZIP. The answer used to carry a
  single `resultUrl` beside it, which was only the first file.
- Asking `get_conversion` again about a result already saved says so (`alreadySaved`, "Already saved
  earlier (no new copy)") instead of reporting the same files as newly saved.
- A folder passed as a file is refused as "a folder, not a file" (it said "File is not a file").
- `list_document_requests` and `find_contact` describe what they return and when to use them.
- The bundled tool list (used when the API can't be reached) says a compression level left out
  follows the preset (Minimal 20, Balanced 50, Maximum 80), as the API now does.
- Each GitHub release carries the `.mcpb` bundle for one-click install in Claude Desktop.
- The lockfile takes the fixed `cross-spawn` (a dependency of the MCP SDK's client, which the server
  doesn't run).

## 0.3.1 (2026-12-20)

- Files and `save_to` folders reached through a symlink into an allowed folder are accepted again.
  0.3.0 refused them, e.g. on macOS a file under `/tmp` or `/var` (which lead to `/private`) when
  the working folder was there. Paths are judged by where they really lead; paths outside still
  get the same refusal whether or not they exist.
- Releases publish only after tests pass on Linux, macOS and Windows.

## 0.3.0 (2026-12-20)

Security fixes (FlexFiles security audit, 2026-12-18, V-67). Both change behaviour:

- **Local files and `save_to` are limited to allowed folders**: the folders the app shares with the
  server (MCP roots) plus `FLEXFILES_ALLOWED_DIRS`; without roots, `FLEXFILES_ALLOWED_DIRS`; without
  either, the working folder (unless it's your home folder or `/`), `~/Documents`, `~/Downloads` and `~/Desktop`. Paths
  elsewhere, and symlinks leading elsewhere, are refused before anything is read or uploaded, and
  `save_to` never creates folders outside. The roots are asked for again when the app says they
  changed. A prompt-injected assistant could otherwise upload any readable document to the account
  (and pass on its result link) or write results into any folder.
- **`create_document_request` saves a draft by default**; it emails recipients only with
  `send: true`, which the tool description reserves for after the user confirms. Before, leaving
  `send` out emailed up to 50 people.
- New setting `FLEXFILES_ALLOWED_DIRS` (README, `server.json`).
- `create_document_request` names the folder the files go to, and says whether the request was sent
  or saved as a draft, also in its structured result (`folderPath`, `summary`). Claude Desktop and
  Claude Code give the assistant the structured result rather than the text, so it couldn't tell
  you the folder before.

## 0.2.2 (2026-12-20)

Fixes from the pre-listing production test (20 Dec 2026: Claude Code, Codex and scripted runs).

- Document requests carry your time zone, so a due date like "2027-01-31" ends at midnight where
  you are, and the emails and upload page show the 31st. Due dates in answers are shown in the
  request's time zone.
- Results report the size before and after ("Size: 232 KB → 196 KB (16% smaller)") and return
  `inputBytes` and `outputBytes`, so the assistant can say what a compression achieved.
- Every tool setting has a description.
- A plan without document requests is told they come with the Business plan.
- README: Codex setup, and how to let conversions run without asking each time.

## 0.2.1 (2026-12-18)

Fixes from a deep test of 0.2.0 (local and production, plus real Claude Code runs).

- `save_to` is checked before anything is uploaded: a file, or a folder that can't be written to,
  is refused without using a conversion. If a finished result still can't be saved, the answer keeps
  its download link and says how to collect it with `get_conversion`.
- `get_conversion` with another `save_to` saves a copy there; `download: false` no longer creates
  the `save_to` folder.
- A folder path typed without spaces ("Clients/Acme") finds the folder FlexFiles shows as
  "Clients / Acme".
- The server tells the assistant which folder relative file paths are read from.
- A result whose name differs from the input only by jpg/jpeg (or tif/tiff, htm/html) is named after
  the tool ("photo - Remove background.jpeg").
- Clear message on Node.js older than 20 instead of a SyntaxError.
- Messages: a 404 that isn't the API's points at `FLEXFILES_API_URL`; "try again in N seconds" only
  on real rate limits (not on "reminder already sent today"); "Compare plans" on plan answers.

## 0.2.0 (2026-12-18)

First npm release. 0.1.0 was never published; its changes are listed here.

**Conversions**

- Tools: `convert_file`, `get_conversion`, `list_conversions`, `list_tools` and `get_account`, covering
  all 29 FlexFiles tools.
- Local files are uploaded only when their content is a PDF, image, Word or HTML file the tool reads;
  https links are passed to FlexFiles to download.
- Results are saved next to the first input (or in `save_to`) without overwriting anything, as one ZIP
  when a tool makes several files.
- Long jobs hand back a `conversion_id` after `wait_seconds` (50 by default), with progress updates.
- Settings are checked against the tool before upload; API errors are passed through as written.
- A conversion that fails comes back as a tool error (`isError`), with FlexFiles' reason.
- Results carry only the fields each tool's output schema declares, so apps that validate results
  keep working when the API adds fields.
- The tool list comes from `GET /api/v1/tools`, with a bundled fallback. The fallback includes Search
  and Replace's `matchCase` and `wholeWord` settings.

**Document requests**

- Tools: `list_document_requests`, `get_document_request` (read-only),
  `create_document_request` and `send_document_request_reminder` (they email people, so they're
  marked `openWorldHint`), `list_request_templates` and `find_contact`.
- Folders and templates can be named ("Clients / Acme", "Year-end accounts"); a name that matches
  more than one returns the choices instead of guessing.
- A key without the access a tool needs gets a message naming the box to tick under Edit access.

**Distribution**

- Listed in the MCP Registry as `io.github.gulzarali-packages/flexfiles-mcp` (`server.json`).
- Releases are published from GitHub Actions with npm provenance.
