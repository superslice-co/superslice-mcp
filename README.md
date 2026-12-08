<p align="center">
  <a href="https://superslice.co"><img src=".github/banner.png" alt="Superslice MCP server" width="100%"></a>
</p>
<p align="center">
  <a href="https://github.com/superslice-co/superslice-mcp/actions/workflows/ci.yml"><img src="https://github.com/superslice-co/superslice-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <img src="https://img.shields.io/badge/Node.js-20%2B-121314" alt="Node.js 20+">
  <img src="https://img.shields.io/badge/licence-MIT-97d9c2" alt="MIT licence">
</p>
<p align="center">
  <a href="https://docs.superslice.co/coding-agents">Docs</a> ·
  <a href="https://github.com/superslice-co/superslice-skills">Agent skill</a> ·
  <a href="https://app.superslice.co/keys">Get an API key</a> ·
  <a href="https://status.superslice.co">Status</a>
</p>

# Superslice MCP server

An MCP server for building with the [Superslice](https://superslice.co) slicing API. It gives your coding agent the Superslice docs and the API while it writes your integration: it can look up an answer, find the exact preset names for your printer, and slice a test model from your project to check its work.

It runs on your machine, so `slice_model` can send a local `.stl` or `.3mf` file.

## Tools

It covers the whole API. Every tool except the docs and catalogue tools needs `SUPERSLICE_API_KEY`.

| Area | Tools |
|---|---|
| Docs | `search_docs`, `read_doc` (API reference pages include the endpoint's OpenAPI description) |
| Catalogue | `list_slicers`, `list_catalogue` (printer, process, filament and plate type names) |
| Slicer versions | `set_slicer_versions` |
| Slices | `slice_model` (a local file, a URL or an uploaded model), `get_slice`, `list_slices` |
| Models | `get_model`, `delete_model` |
| Partner presets | `upload_presets`, `list_partner_presets`, `get_partner_preset`, `rename_partner_preset`, `delete_partner_preset` |
| Pricing rules | `get_pricing`, `set_pricing`, `delete_pricing` |

Ask "use this preset" and your agent uploads the exported file with `upload_presets`, waits for the check, and slices with its `preset_id`.

Tools that change your organisation are marked as such, so your client asks before it runs them. `slice_model` runs a real slice that counts toward your plan; slicing the same file with the same settings again is a free cache hit.

## Install

Create an API key at [app.superslice.co](https://app.superslice.co/keys) and set it in your shell as `SUPERSLICE_API_KEY`. The docs and catalogue tools work without one.

**Claude Code.** The [Superslice plugin](https://github.com/superslice-co/superslice-skills) installs this server together with the agent skill:

```
/plugin marketplace add superslice-co/superslice-skills
/plugin install superslice@superslice
```

Or add the server on its own:

```bash
claude mcp add superslice -e SUPERSLICE_API_KEY="$SUPERSLICE_API_KEY" -- npx -y @superslice-co/mcp
```

**Cursor.** In `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "superslice": {
      "command": "npx",
      "args": ["-y", "@superslice-co/mcp"],
      "env": { "SUPERSLICE_API_KEY": "${env:SUPERSLICE_API_KEY}" }
    }
  }
}
```

If the key doesn't come through, put the key itself in `env` and keep the file out of git.

**Codex.** In `~/.codex/config.toml`:

```toml
[mcp_servers.superslice]
command = "npx"
args = ["-y", "@superslice-co/mcp"]
env_vars = ["SUPERSLICE_API_KEY"]
tool_timeout_sec = 300 # uploading presets and slicing wait up to a few minutes
```

**Any other client.** Run `npx -y @superslice-co/mcp` over stdio with `SUPERSLICE_API_KEY` in its environment.

Never commit the key. Each example above reads it from your environment.

## Try it

> Which plate types does the Bambu Lab A1 take?

> Slice ./test/bracket.stl on a Bambu Lab A1 with Bambu PLA Basic and tell me the print time.

> How do I verify a Superslice callback in Python?

> Use my filament preset in ./presets/my-pla.bbsflmt and slice the bracket again.

> Charge 0.05 per gram and 2 per hour, with a 5 dollar minimum.

## Develop

```bash
npm install
npm test
```

The tests call the live docs and the public catalogue, so they need a network connection but no key. Set `SUPERSLICE_API_URL` to point the server at another API, such as a local one.

MIT licence.
