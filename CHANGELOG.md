# Changelog

## 0.2.0 (unreleased)

- Document request tools: `list_document_requests`, `get_document_request` (read-only),
  `create_document_request` and `send_document_request_reminder` (they email people, so they're
  marked `openWorldHint`), `list_request_templates` and `find_contact`.
- Folders and templates can be named ("Clients / Acme", "Year-end accounts"); a name that matches
  more than one returns the choices instead of guessing.
- A key without the access a tool needs gets a message naming the box to tick under Edit access.

## 0.1.0 (unreleased)

First release.

- Tools: `convert_file`, `get_conversion`, `list_conversions`, `list_tools` and `get_account`, covering
  all 29 FlexFiles tools.
- Local files are uploaded only when their content is a PDF, image, Word or HTML file the tool reads;
  https links are passed to FlexFiles to download.
- Results are saved next to the first input (or in `save_to`) without overwriting anything, as one ZIP
  when a tool makes several files.
- Long jobs hand back a `conversion_id` after `wait_seconds` (50 by default), with progress updates.
- Settings are checked against the tool before upload; API errors are passed through as written.
- The tool list comes from `GET /api/v1/tools`, with a bundled fallback.
