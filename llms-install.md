# Install pixzoo-mcp (instructions for AI agents)

This MCP server uses stdio transport and requires Node.js 18 or later. It needs one environment variable, `PIXZOO_API_KEY`: the user's own pixzoo.ai API key, created at https://pixzoo.ai/openapi/#apikey. The user sets `PIXZOO_API_KEY` in their MCP client's configuration (the `env` block below) themselves. As the agent, never ask for, print or store the key, and never invent one: add the server with the placeholder and let the user fill it in. Generations spend the user's pixzoo.ai credits.

## Option 1: run straight from GitHub (works today)

Add this to the MCP settings file (for Cline: `cline_mcp_settings.json`):

```json
{
  "mcpServers": {
    "pixzoo-compare": {
      "command": "npx",
      "args": ["-y", "github:pixzoo/pixzoo-mcp"],
      "env": { "PIXZOO_API_KEY": "<the user's pixzoo.ai API key>" }
    }
  }
}
```

## Option 2: clone and run locally

```bash
git clone https://github.com/pixzoo/pixzoo-mcp.git
cd pixzoo-mcp
npm install
```

Then configure the server with the absolute path to `src/server.js`:

```json
{
  "mcpServers": {
    "pixzoo-compare": {
      "command": "node",
      "args": ["/absolute/path/to/pixzoo-mcp/src/server.js"],
      "env": { "PIXZOO_API_KEY": "<the user's pixzoo.ai API key>" }
    }
  }
}
```

## Check that it works

After the user has set the key, verify the setup by calling `list_models` and then `quote_comparison` (both are free and submit nothing; `quote_comparison` also checks the key and reports a missing or rejected key). Then try: "Compare nano-banana-2 and gpt-image-2 for 'a red panda reading'". The assistant should call `quote_comparison` and show a price quote first. Nothing is submitted, and no credits are spent, until the user approves the quote.

Tools: `list_models`, `quote_comparison`, `submit_comparison`, `get_comparison`.
