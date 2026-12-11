# SMS Breezy MCP

A small Netlify function that lets Claude read Breezy scorecards and move
candidates between pipeline stages for Sandwich Montessori School. The Breezy
credential lives in a Netlify environment variable, never in a chat.

- Netlify project: `smsbreezyclaudemcp`
- Site id: `7fc74960-bf0a-43dd-8b2e-3fb769a072fe`
- Health page: https://smsbreezyclaudemcp.netlify.app/mcp

Deploys happen automatically from this repository. Every push to `main` builds
and bundles the function, so there is no command line step and no way for a
deploy to land on the wrong project.

## Environment variables

Set these in Netlify, under Site configuration then Environment variables.
Netlify bakes them into the function at build time, so after changing one you
have to trigger a new deploy.

| Variable | What it is |
| --- | --- |
| `BREEZY_TOKEN` | A Breezy Personal Access Token, starting `breezy_pat_`. Create it in Breezy under your own account settings. Breezy shows it once. |
| `BREEZY_COMPANY_ID` | The school's Breezy company id. Already set. |
| `MCP_PATH_TOKEN` | The secret string in the connector URL. Already set. |

Never paste the Breezy token into a chat. It only needs to exist in Breezy and
in that Netlify field.

## Checking it works

The health page should list the tools and show `BREEZY_TOKEN: true`:

    curl -sS "https://smsbreezyclaudemcp.netlify.app/mcp?check=1"

Then the real test, which is what a connector actually does. Replace
`PATH_TOKEN` with the value of `MCP_PATH_TOKEN`:

    curl -sS -o /dev/null -w "%{http_code}\n" -X POST "https://smsbreezyclaudemcp.netlify.app/mcp/PATH_TOKEN" -H "content-type: application/json" -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'

200 means ready to connect. 401 means the path token in the URL does not match
the environment variable. 404 means the function was not bundled.

## Connecting it to Claude

Settings, then Connectors, then Add custom connector. Paste the URL including
the path token. Leave the OAuth fields empty. Then start a new chat, because a
connector added mid-session is not picked up by a session already running.

## The tools

Read only:

- `breezy_positions` lists positions with their ids
- `breezy_stages` lists a position's pipeline stages with their ids
- `breezy_candidates` lists candidates on a position
- `breezy_candidate` returns one candidate's full record
- `breezy_candidate_score` works out the scorecard percentage and whether it
  clears the school's 70 percent bar
- `breezy_get` reads any Breezy API path, for exploring

Writes:

- `breezy_move_candidate` moves one candidate to a different stage. This is the
  only tool that changes anything. Moving a candidate fires that stage's
  automations, so the candidate may be emailed.

## Why the URL has a token in it

This server can move candidates, so the endpoint is gated. Claude's connector
dialog can send a URL but cannot send custom headers, so the gate is a secret
path rather than a header. Anyone with the full URL can call these tools. To
rotate it, change `MCP_PATH_TOKEN` in Netlify, trigger a deploy, and update the
connector URL.

## A note on the scoring scale

Breezy rates each scorecard criterion on a five point scale, shown in the
interface as two thumbs down through two thumbs up. The function converts those
to 1 through 5 and reports the average as a percentage, so the floor is 20
percent and not zero. All neutral comes out at 60 percent and all single thumbs
up at 80 percent. The school's bar is 70 percent or better to advance, and
below that a candidate goes to Holding rather than being disqualified.
