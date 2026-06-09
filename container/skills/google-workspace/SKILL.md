---
name: google-workspace
description: "Main-chat-only. Use when asked to interact with Google Drive, Docs, Sheets, Slides, or Contacts — listing, searching, reading, writing, uploading, or managing any of them. Not available from non-main groups (CLI exits with an error). Do not use for Gmail."
scope: main
allowed-tools: Bash(gws *)
---

# Google Workspace

**Scope: main chat only.** If asked from a non-main group, tell the user to send the request from the main chat — the CLI will reject with an error.

Use `gws <service> <operation> ...` for any Google Drive, Docs, Sheets, Slides, or Contacts task. For Gmail, use the gmail skill instead.

> **zsh gotcha:** Ranges containing `!` (e.g. `Sheet1!A1`) must use double quotes — single quotes cause history expansion: `--range "Sheet1!A1:D10"`

## Helper Commands

| Command | Description |
|---------|-------------|
| `gws drive +upload <file>` | Upload a file to Drive (MIME type auto-detected) |
| `gws sheets +read --spreadsheet <ID> --range <RANGE>` | Read values (e.g. `"Sheet1!A1:C10"`) |
| `gws sheets +append --spreadsheet <ID> --values <csv>` | Append a single row of comma-separated values |
| `gws sheets +append --spreadsheet <ID> --json-values <JSON>` | Append multiple rows: `'[["a","b"],["c","d"]]'` |
| `gws docs +write --document <ID> --text <TEXT>` | Append plain text to a document |

## Drive

**Exclude trash** — file listing includes trash by default:
```bash
gws drive files list --params '{"q":"trashed=false","fields":"files(id,name,mimeType)"}'
```

**Paginate** — `--page-all` auto-fetches all pages (NDJSON); `--page-limit` caps pages:
```bash
gws drive files list --params '{"q":"trashed=false"}' --page-all --page-limit 20
```

**Export** — Docs/Sheets/Slides cannot be downloaded directly; use `files export`:
```bash
gws drive files export --params '{"fileId":"DOC_ID","mimeType":"application/pdf"}' --output report.pdf
gws drive files export --params '{"fileId":"DOC_ID","mimeType":"text/plain"}' --output report.txt
gws drive files export --params '{"fileId":"SHEET_ID","mimeType":"text/csv"}' --output data.csv
```

**Share a file:**
```bash
gws drive permissions create \
  --params '{"fileId":"FILE_ID","fields":"id"}' \
  --json '{"role":"reader","type":"user","emailAddress":"someone@example.com"}'
```

## Finding IDs

IDs are the segment after `/d/` in the URL:
- `https://docs.google.com/document/d/<ID>/edit`
- `https://docs.google.com/spreadsheets/d/<ID>/edit`
- `https://docs.google.com/presentation/d/<ID>/edit`
- `https://drive.google.com/file/d/<ID>/view`
- Contact resource names: `resourceName` field in `connections list` or `searchContacts` output

## Contacts

### Resource names

Contact resource names have the form `people/c<numericId>` (e.g. `people/c12345678901234567`). Retrieve from `connections list` or `searchContacts` → `resourceName`.

### List all contacts

```bash
gws people people connections list \
  --params '{"resourceName":"people/me","personFields":"names,emailAddresses,phoneNumbers,organizations"}'
```

### Search contacts

Send an empty-query warmup first or results may be stale:
```bash
gws people people searchContacts --params '{"query":"","readMask":"names,emailAddresses,phoneNumbers"}'
gws people people searchContacts --params '{"query":"Alice","readMask":"names,emailAddresses,phoneNumbers"}'
```

### Get a contact

```bash
gws people people get \
  --params '{"resourceName":"people/c1234567890","personFields":"names,emailAddresses,phoneNumbers,organizations,addresses,birthdays,biographies"}'
```

### Create a contact

```bash
gws people people createContact --json '{
  "names": [{"givenName": "Alice", "familyName": "Smith"}],
  "emailAddresses": [{"value": "alice@example.com", "type": "work"}],
  "phoneNumbers": [{"value": "+1-555-0100", "type": "mobile"}]
}'
```

### Update a contact

```bash
# Only include changed fields; list them in updatePersonFields
gws people people updateContact \
  --params '{"resourceName":"people/c1234567890","updatePersonFields":"phoneNumbers"}' \
  --json '{"phoneNumbers": [{"value": "+1-555-0199", "type": "mobile"}]}'
```

### Delete a contact

```bash
gws people people deleteContact \
  --params '{"resourceName":"people/c1234567890"}'
```

### Other contacts (auto-created from interactions)

To promote an auto-created contact to your real contacts:
```bash
gws people otherContacts list --params '{"readMask":"names,emailAddresses,phoneNumbers"}'

# Warmup (required, same as searchContacts), then search:
gws people otherContacts search --params '{"query":"","readMask":"names,emailAddresses,phoneNumbers"}'
gws people otherContacts search --params '{"query":"Bob","readMask":"names,emailAddresses,phoneNumbers"}'

# Promote to myContacts:
gws people otherContacts copyOtherContactToMyContactsGroup \
  --params '{"resourceName":"otherContacts/c1234567890"}' \
  --json '{"copyMask":"names,emailAddresses,phoneNumbers"}'
```

### Contact groups

```bash
gws people contactGroups list
gws people contactGroups create --json '{"contactGroup":{"name":"VIP"}}'
gws people contactGroups get --params '{"resourceName":"contactGroups/abc123"}'
gws people contactGroups delete --params '{"resourceName":"contactGroups/abc123"}'
```

## Exploring the Full API

```bash
gws <service> --help              # browse resources and methods
gws schema drive.files.list       # inspect required params, types, and defaults
gws schema people.people.createContact
```
