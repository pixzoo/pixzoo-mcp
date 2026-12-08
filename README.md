# PixZoo Model Comparison (MCP server)

Send one prompt, get 2 to 4 image or video models side by side. Pick from dozens of image and video models, live from [pixzoo.ai](https://pixzoo.ai/), and review the results on one local comparison page.

## Tools

| Tool | What it does |
|---|---|
| `list_models` | Lists the pixzoo.ai image and video models that can be compared from a text prompt, with their options and pricing. Free. |
| `quote_comparison` | Prices a comparison of 2 to 4 models for one prompt and checks that pixzoo.ai accepts the API key. Spends no credits and submits nothing. Returns a quote id. |
| `submit_comparison` | Submits a quote you have approved (it takes only the quote id) and sends one generation per model. Spends credits. Only call it after the user has seen and approved the quote. If the client supports MCP elicitation, the user is asked to confirm the models and credits before anything is sent. |
| `get_comparison` | Checks a submitted comparison, downloads finished results to your computer and builds a local comparison page. Free. |

## Credits

Comparisons spend credits from **your own pixzoo.ai account**, so the server needs your API key.

- You must always quote first and submit second. `submit_comparison` accepts only a quote id, never a new prompt or model list.
- A quote is valid for 10 minutes. The price in a quote is an estimate; the credits actually used are the ones shown on pixzoo.ai.
- Whether credits are returned for a failed generation follows the pixzoo.ai task record. This server does not retry and does not resubmit.
- Generate a single model separately (through the remote MCP at `https://pixzoo.ai/api/mcp/` using its `generate_media` tool) only when pixzoo.ai reports that model's task failed, when it was rejected (not enough credits or a key problem), or when it was not submitted. A separate generation is a new generation and spends credits again.
- If a model's outcome is unknown, do not generate it again; check your task history at https://pixzoo.ai/activity/ai-tasks/.
- Calling `submit_comparison` again with the same quote id never resends a model. If it times out, call `get_comparison` with the same id.
- Default sets: images use nano-banana-2, gpt-image-2, seedream-5.0 and z-image-turbo (about 6 credits in total). Videos use seedance-2.0-mini, grok-imagine-video and wan3.0-video for 5 seconds (about 36 credits in total). Each model runs at each model's lowest or default resolution; the quote shows it for every model.

Duplicate-submit protection works on the same computer under the same user directory.

## Install

Requires Node.js 18 or later. Create an API key at https://pixzoo.ai/openapi/#apikey and set `PIXZOO_API_KEY` in your MCP client's configuration yourself (the `env` entries below). An AI assistant helping with the setup should never ask for, print or store the key; to verify the setup it calls `list_models` and then `quote_comparison`, which are free and submit nothing; `quote_comparison` also checks the key and reports a missing or rejected key.

Installing from GitHub (`npx -y github:pixzoo/pixzoo-mcp`) needs git on your computer; check with `git --version`. Installing from npm, without git, is coming soon.

Do not commit project-level config files that contain your API key to a repository.

### Claude Desktop

Add this to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "pixzoo-compare": {
      "command": "npx",
      "args": ["-y", "github:pixzoo/pixzoo-mcp"],
      "env": { "PIXZOO_API_KEY": "your-pixzoo-api-key" }
    }
  }
}
```

On Windows, Claude Desktop may need `npx` started through `cmd`:

```json
{
  "mcpServers": {
    "pixzoo-compare": {
      "command": "cmd",
      "args": ["/c", "npx", "-y", "github:pixzoo/pixzoo-mcp"],
      "env": { "PIXZOO_API_KEY": "your-pixzoo-api-key" }
    }
  }
}
```

### Claude Code

```bash
claude mcp add pixzoo-compare -e PIXZOO_API_KEY=your-pixzoo-api-key -- npx -y github:pixzoo/pixzoo-mcp
```

### Cursor

Add to `~/.cursor/mcp.json` (or the project's `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "pixzoo-compare": {
      "command": "npx",
      "args": ["-y", "github:pixzoo/pixzoo-mcp"],
      "env": { "PIXZOO_API_KEY": "your-pixzoo-api-key" }
    }
  }
}
```

### Codex

Add to `~/.codex/config.toml`:

```toml
[mcp_servers.pixzoo-compare]
command = "npx"
args = ["-y", "github:pixzoo/pixzoo-mcp"]

[mcp_servers.pixzoo-compare.env]
PIXZOO_API_KEY = "your-pixzoo-api-key"
```

The npm package (`npx -y pixzoo-mcp`) is coming soon.

## Results

Finished images and videos are saved on your computer, and the comparison page opens from:

```
~/pixzoo-comparisons/<batch id>/index.html
```

![Comparison page](assets/screenshot.png)

## Example prompts

- "Compare nano-banana-2 and gpt-image-2 for 'a red panda reading a book in a library'."
- "Compare four image models on a watercolor poster of a lighthouse at dawn, 16:9."
- "Compare three video models for 'a paper boat drifting down a rainy street', 5 seconds."

## License

MIT
