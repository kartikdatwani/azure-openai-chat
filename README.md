# Azure OpenAI Chat

A responsive, locally runnable chat app for your Azure OpenAI `gpt-5-mini` deployment. Plain HTML/CSS/JavaScript with a Node.js server, native `fetch`, and no third-party dependencies.

## Run locally

Requires **Node.js 22 or later** and an existing Azure OpenAI deployment.

```powershell
Copy-Item .env.example .env
notepad .env
npm start
```

Put your resource API key in `.env`. The example already points to the personal Azure resource; change the endpoint/deployment if using a different one. Never put the key in browser code or commit it. `.env` is ignored by Git.

Open **http://127.0.0.1:3000**. Keep the terminal running; press Ctrl+C to stop. If the port is busy, change `PORT` in `.env` and use that port in the URL. There is no dependency installation step.

## Chat behavior

- Multi-turn conversations, keyboard submission (Enter; Shift+Enter for a newline), pending state, actionable errors, and new-chat reset.
- Conversation text exists only in page memory. Reloading or starting a new chat clears it. Text is rendered as plain text, not executable HTML or Markdown.
- A failed request restores your unsent message without adding a broken turn to history.
- Each request sends the conversation to Azure OpenAI. The server caps history at 24 messages / 24,000 characters and each response at 512 completion tokens with `reasoning_effort: minimal`. Truncated responses are labeled. Start a new chat at the history limit.
- Only one model request runs at a time. Requests time out after 60 seconds. Reset is disabled during generation; reloading does not guarantee cancellation before Azure bills usage.

## Configuration and safety

| Variable | Purpose |
| --- | --- |
| `AZURE_OPENAI_ENDPOINT` | HTTPS resource endpoint, e.g. `https://your-resource.openai.azure.com/` |
| `AZURE_OPENAI_DEPLOYMENT` | Deployment name, default `gpt-5-mini`; must support the configured reasoning/token parameters |
| `AZURE_OPENAI_API_KEY` | Server-only resource key |
| `PORT` | Local port, default `3000` |

The browser calls `/api/chat`; the server authenticates to `/openai/v1/chat/completions`. Keys and upstream response/error bodies are never logged or returned to the browser. Logs contain only generic errors and upstream HTTP status codes. The server binds only to `127.0.0.1`, validates the request host and browser origin, and serves only explicitly allowed static files. Do not expose this unauthenticated local tool to a network or deploy it publicly without authentication, rate limiting, and production credential management (prefer managed identity).

**Azure requests are billable. There is no custom $20 hard cap or budget alert configured.** The subscription's existing credit-based spending limit is separate and unchanged. Local request/response limits reduce individual request size; they are not a monetary cap. Chat content leaves your computer for Azure; do not send information you are not permitted to share with that resource.

This project provisions no infrastructure and does not change Azure resources or subscription settings.

## Checks

```powershell
npm run check
npm test
```

Tests use a mocked Azure transport and do not make billable requests. They cover configuration, conversation validation, static-file isolation, origin checks, credential isolation, generation limits, concurrency, and upstream failures.
