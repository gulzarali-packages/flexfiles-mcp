# FlexFiles MCP server

Use [FlexFiles](https://flexfiles.io) from Claude, Cursor, VS Code and other AI apps. Ask "compress
report.pdf", "merge these two PDFs" or "make this scan searchable", and the assistant runs the
FlexFiles tool and saves the result next to your file.

It covers all 29 FlexFiles tools: compress, merge, split, convert to and from Word, Excel,
PowerPoint, JPG, HTML and text, OCR, protect and unlock, repair, deskew, flatten, add pages, links,
headers and footers, search and replace, remove annotations, and image convert, compress, enhance
and background removal.

## What you need

- A FlexFiles **Pro or Business** plan and an API key from
  [Account → API Keys](https://flexfiles.io/en/account#api-keys).
- Node.js 20 or newer.

## Set it up

Replace `ff_your_key` with your key in the snippets below.

**Claude Code**

```bash
claude mcp add flexfiles --env FLEXFILES_API_KEY=ff_your_key -- npx -y @flexfiles-hq/mcp
```

**Claude Desktop**: Settings → Developer → Edit Config, then add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "flexfiles": {
      "command": "npx",
      "args": ["-y", "@flexfiles-hq/mcp"],
      "env": { "FLEXFILES_API_KEY": "ff_your_key" }
    }
  }
}
```

**Cursor**: the same `mcpServers` block in `~/.cursor/mcp.json` (all projects) or
`.cursor/mcp.json` (one project).

**VS Code** (agent mode): `.vscode/mcp.json`. VS Code asks for the key once and stores it securely:

```json
{
  "inputs": [
    { "type": "promptString", "id": "flexfiles-key", "description": "FlexFiles API key", "password": true }
  ],
  "servers": {
    "flexfiles": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@flexfiles-hq/mcp"],
      "env": { "FLEXFILES_API_KEY": "${input:flexfiles-key}" }
    }
  }
}
```

**Codex**: `~/.codex/config.toml`. Codex asks before every FlexFiles action; the last two lines let
conversions run without asking each time (the tools that email people still ask):

```toml
[mcp_servers.flexfiles]
command = "npx"
args = ["-y", "@flexfiles-hq/mcp"]
env = { FLEXFILES_API_KEY = "ff_your_key" }

[mcp_servers.flexfiles.tools.convert_file]
approval_mode = "approve"
```

Other apps that run local MCP servers take the same command (`npx -y @flexfiles-hq/mcp`) and
environment variable.

## Tools

| Tool | What it does |
| --- | --- |
| `convert_file` | Runs a FlexFiles tool on local files or https links, waits for the result (50 s by default) and saves it locally. |
| `get_conversion` | Checks a conversion that took longer and saves its result once it's done. |
| `list_conversions` | Lists recent conversions, newest first, across the workspaces the key's owner has. |
| `list_tools` | Shows each tool's accepted files and settings (passwords, page ranges, formats). |
| `get_account` | Shows which FlexFiles account and plan the key uses. |
| `list_document_requests` | Lists document requests (files asked of clients and others) and how many people are done. |
| `get_document_request` | Shows who has sent what on one request: missing, waiting for review or overdue items. |
| `create_document_request` | Saves a request for documents (through a private upload link, from a template or a list) as a draft. Emails no one. |
| `send_document_request` | Creates a request the same way and emails it to each person now. Marked destructive, so apps that confirm such tools ask you first. |
| `send_document_request_reminder` | Reminds one person, or everyone who still owes something (once a day per person). |
| `list_request_templates` | Lists saved request templates and what each asks for. |
| `find_contact` | Finds saved contacts by name, email, organization or reference. |

The document request tools need a key with document request access (Account > API Keys > Edit
access) on a plan with document requests. `create_document_request` only ever saves a draft; review
and send drafts in FlexFiles under Workspace > Requests. Emailing a new request takes the separate
`send_document_request`, which is marked destructive so apps that confirm such tools ask you before
it runs; the assistant is told to use it only after you confirm the recipients and wording. Not
every app asks on its own, so if yours lets you choose, keep `send_document_request` on "ask".
It makes a new request: a draft saved earlier is sent from FlexFiles. `send_document_request_reminder`
emails at once, at most once a day per person.

Example requests:

- "Compress ~/Documents/report.pdf as much as possible."
- "Merge invoice-1.pdf and invoice-2.pdf, in that order."
- "Convert contract.pdf to Word, pages 1 to 3 only."
- "Protect payslip.pdf with the password I give you."
- "Make scan.pdf searchable; it's in French."
- "What's still missing for Sam Lee on the year-end request?"
- "Send the Year-end accounts request to ana@example.com, files into Clients / Ruiz, due 31 January."

## Files and safety

- **Only allowed folders are used.** Local files are read, and results saved, only inside:
  1. the folders your AI app shares with the server (MCP roots, e.g. the open project or workspace),
     plus any in `FLEXFILES_ALLOWED_DIRS`, when the app shares roots;
  2. otherwise the folders in `FLEXFILES_ALLOWED_DIRS`, when it's set;
  3. otherwise the server's working folder (unless that's your home folder or `/`, where desktop
     apps start servers), `~/Documents`, `~/Downloads` and `~/Desktop`.

  A path elsewhere, or a symlink leading elsewhere, is refused before anything is read or
  uploaded, so a document asking the assistant to upload `~/Private/tax-return.pdf` or save into
  another folder gets nowhere. To use other folders, list them in `FLEXFILES_ALLOWED_DIRS`.
- **Network and device paths are refused before they're looked up.** On Windows, merely checking
  a path like `\\server\share\x.pdf` or `file://server/share/x.pdf` connects to that server and can
  send your Windows sign-in to it. Device paths (`\\?\…`, `\\.\…`) and `file://` links naming another
  computer are always refused; other network paths only work inside a share you allowed (e.g. in
  `FLEXFILES_ALLOWED_DIRS`).
- **Results are saved next to the first input file**, or in the folder you name. Nothing is
  overwritten: when FlexFiles names the result like the original, it's saved as
  `report - Compress PDF.pdf`, and clashes get ` (1)`, ` (2)`. Your originals are never changed.
- **Saved results come back as local paths, not links.** The assistant gets a result's signed
  download link only when it isn't saved: with `download: false`, or when saving it failed.
- **Only documents are sent.** A local file is uploaded only when its content is a PDF, image, Word
  or HTML file of the kind the tool reads. Anything else (keys, `.env` files, archives, folders) is
  refused before upload, so a document asking the assistant to "compress ~/.ssh/id_rsa" gets
  nowhere.
- **Links:** an https link is passed to FlexFiles, which downloads it itself (the link must be
  public and the download must finish within 15 seconds).
- Files go to your FlexFiles account and are kept as your plan's retention rules say; see the
  [privacy policy](https://flexfiles.io/en/privacy).
- The key is sent only to the FlexFiles API, never to download links, and requests carrying it don't
  follow redirects.

## Settings

| Variable | Meaning |
| --- | --- |
| `FLEXFILES_API_KEY` | Your FlexFiles API key (required for conversions). |
| `FLEXFILES_API_URL` | API address; defaults to `https://api.flexfiles.io/api/v1`. |
| `FLEXFILES_ALLOWED_DIRS` | Folders the server may read files from and save results to, separated like `PATH` (`:` on macOS and Linux, `;` on Windows), e.g. `~/Documents:~/Work`. Added to your app's roots; without roots it replaces the default (working folder, Documents, Downloads, Desktop). |

Long conversions: `convert_file` waits up to `wait_seconds` (50 by default), sending progress
updates to apps that show them. A job still running after that comes back with a `conversion_id`;
the assistant collects it later with `get_conversion`.

Usage counts against your plan's daily conversions and API limits (30 conversions a minute).
FlexFiles records that a conversion came from this server (`X-FlexFiles-Client: mcp-local/<version>`)
to count usage per integration.

## Troubleshooting

- **"No FlexFiles API key is set"**: add `FLEXFILES_API_KEY` to the server's `env` and restart the app.
- **"API access is no longer available on your current plan"**: API keys need Pro or Business.
- **"… isn't a PDF, image, Word or HTML file"**: the file isn't a kind FlexFiles reads, or isn't
  what its name says.
- **"… is outside the folders FlexFiles may use"**: the file or `save_to` isn't in an allowed folder
  (see Files and safety). Move the file, or add its folder to `FLEXFILES_ALLOWED_DIRS` in the
  server's `env` and restart the app.
- **"… is a network path"** or **"… is a Windows device path"**: name the file by a local path
  (`C:\Users\…`, or a mapped drive letter) instead, or add the network share's folder to
  `FLEXFILES_ALLOWED_DIRS`.
- **Results land in an odd folder**: some desktop apps start servers in `/`; pass `save_to`, or
  use absolute paths. Results of links go to the server's working folder, or to `~/Downloads` when
  that's `/` (or to the first allowed folder when neither is allowed).

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
npm run update-catalog   # refresh the bundled tool list from the API
```

The server reads the tool list from `GET /api/v1/tools` at startup and falls back to the bundled
copy in `src/catalogFallback.ts` when the API can't be reached.

## License

MIT
