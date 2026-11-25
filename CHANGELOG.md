# Changelog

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
