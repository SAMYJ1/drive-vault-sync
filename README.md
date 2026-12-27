# Drive Vault Sync

An independent Obsidian plugin and Cloudflare Worker for syncing ordinary Markdown notes through a private Google Drive folder. Designed for iPhone and macOS.

**Development preview.** Use a new, empty test vault. Never combine multiple sync tools in the same folder. The project does not import existing Drive folders or propagate deletions automatically.

## Architecture

- The plugin keeps the local files usable offline. It saves sync metadata separately from device credentials.
- A self-hosted Worker handles Google OAuth and checks access to the configured account. A SQLite-backed Durable Object coordinates edits and remembers operation receipts.
- Google Drive stores plain Markdown under an app-created root using the per-file scope. The service operator and Google can read synced content. There is no end-to-end encryption.
- The public source contains no shared OAuth secret. Each installation of the service requires its own Google Web client and Cloudflare configuration.

This project is not affiliated with Obsidian, Google, or Cloudflare.
