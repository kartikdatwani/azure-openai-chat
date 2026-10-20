import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const assets = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);
const MAX_MESSAGES = 24;
const MAX_CHARACTERS = 24000;
const MAX_BODY_BYTES = 128000;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function loadConfig(env = process.env) {
  const endpoint = new URL(env.AZURE_OPENAI_ENDPOINT || 'https://invalid.local');
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname !== '/' ||
      !endpoint.hostname.endsWith('.openai.azure.com')) {
    throw new Error('AZURE_OPENAI_ENDPOINT must be an Azure OpenAI HTTPS resource URL.');
  }
  if (!env.AZURE_OPENAI_API_KEY || env.AZURE_OPENAI_API_KEY === 'replace-with-your-resource-key') {
    throw new Error('Set AZURE_OPENAI_API_KEY in your local .env file.');
  }
  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  return {
    endpoint: endpoint.origin,
    deployment: env.AZURE_OPENAI_DEPLOYMENT || 'gpt-5-mini',
    apiKey: env.AZURE_OPENAI_API_KEY,
    port,
  };
}

export function validateMessages(body) {
  if (!body || !Array.isArray(body.messages) || body.messages.length === 0 ||
      body.messages.length > MAX_MESSAGES || body.messages.length % 2 !== 1) {
    throw new RequestError(400, 'Send 1 to 24 alternating messages, ending with your message.');
  }
  let characters = 0;
  const messages = body.messages.map((message, index) => {
    if (!message || message.role !== (index % 2 === 0 ? 'user' : 'assistant') ||
        typeof message.content !== 'string' || !message.content.trim()) {
      throw new RequestError(400, 'Messages must alternate between user and assistant and contain text.');
    }
    characters += message.content.length;
    return { role: message.role, content: message.content };
  });
  if (characters > MAX_CHARACTERS) {
    throw new RequestError(400, 'This conversation is too long. Start a new chat (24,000 character limit).');
  }
  return messages;
}

async function readJson(request) {
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > MAX_BODY_BYTES) {
      throw new RequestError(413, 'Request is too large. Start a new chat or shorten your message.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new RequestError(400, 'Request must contain valid JSON.');
  }
}

function json(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

export function createApp(config, { fetchImpl = fetch, logger = console } = {}) {
  let busy = false;
  return createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const expectedHost = `127.0.0.1:${request.socket.localPort}`;
    const localhost = `localhost:${request.socket.localPort}`;
    if (![expectedHost, localhost].includes(request.headers.host)) {
      return json(response, 403, { error: 'Only local requests are allowed.' });
    }
    const path = request.url;
    try {
      if (request.method === 'GET' && assets.has(path)) {
        const [file, contentType] = assets.get(path);
        const content = await readFile(new URL(`./public/${file}`, import.meta.url));
        response.writeHead(200, { 'Content-Type': contentType });
        return response.end(content);
      }
      if (request.method === 'GET' && path === '/api/config') {
        return json(response, 200, {
          deployment: config.deployment,
          maxMessages: MAX_MESSAGES,
          maxCharacters: MAX_CHARACTERS,
        });
      }
      if (path !== '/api/chat') {
        return json(response, 404, { error: 'Not found.' });
      }
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        return json(response, 405, { error: 'Use POST for chat requests.' });
      }
      if (request.headers.origin !== `http://${request.headers.host}`) {
        throw new RequestError(403, 'Chat requests must come from this local app.');
      }
      if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        throw new RequestError(415, 'Send requests as application/json.');
      }
      const messages = validateMessages(await readJson(request));
      if (busy) {
        throw new RequestError(429, 'A response is already in progress. Please wait and try again.');
      }
      busy = true;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 60000);
      const disconnect = () => controller.abort();
      response.once('close', disconnect);
      try {
        const upstream = await fetchImpl(`${config.endpoint}/openai/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'api-key': config.apiKey },
          body: JSON.stringify({
            model: config.deployment,
            messages: [
              { role: 'system', content: 'You are a helpful assistant. Be clear and concise.' },
              ...messages,
            ],
            reasoning_effort: 'minimal',
            max_completion_tokens: 512,
          }),
          signal: controller.signal,
          redirect: 'error',
        });
        if (!upstream.ok) {
          logger.error(`Azure OpenAI request failed (HTTP ${upstream.status}).`);
          const errors = {
            400: 'Azure rejected this request. Your message may have triggered a content filter; rephrase it or start a new chat.',
            401: 'Azure authentication failed. Check the server API key.',
            403: 'Azure denied access. Check resource permissions and network settings.',
            404: 'Azure deployment not found. Check the endpoint and deployment name.',
            429: 'Azure is rate limiting requests or quota is exhausted. Wait a moment and try again.',
          };
          throw new RequestError(upstream.status === 429 ? 429 : 502,
            errors[upstream.status] || 'Azure is temporarily unavailable. Please try again.');
        }
        const result = await upstream.json();
        const choice = result.choices?.[0];
        if (choice?.finish_reason === 'content_filter') {
          throw new RequestError(422, 'Azure filtered the response. Try rephrasing your message.');
        }
        const content = choice?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          logger.error('Azure OpenAI returned no text.');
          throw new RequestError(502, 'Azure returned no text within the response limit. Try a simpler request.');
        }
        if (!response.destroyed) {
          json(response, 200, { content, truncated: choice.finish_reason === 'length' });
        }
      } catch (error) {
        if (error instanceof RequestError) throw error;
        logger.error(controller.signal.aborted ? 'Azure request timed out or was cancelled.' : 'Azure request failed.');
        throw new RequestError(502, controller.signal.aborted
          ? 'The request timed out. Please try again.'
          : 'Could not reach Azure OpenAI. Check your connection and server configuration.');
      } finally {
        clearTimeout(timeout);
        response.off('close', disconnect);
        busy = false;
      }
    } catch (error) {
      if (!(error instanceof RequestError)) logger.error('Local server request failed.');
      if (!response.destroyed) {
        json(response, error instanceof RequestError ? error.status : 500,
          { error: error instanceof RequestError ? error.message : 'The local server encountered an error.' });
      }
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const config = loadConfig();
    const app = createApp(config);
    app.on('error', (error) => {
      console.error(error.code === 'EADDRINUSE' ? 'Port is in use. Set another PORT in .env.' : 'Could not start the local server.');
      process.exitCode = 1;
    });
    app.listen(config.port, '127.0.0.1', () => {
      console.log(`Azure OpenAI Chat is ready at http://127.0.0.1:${config.port}`);
    });
  } catch (error) {
    console.error(error instanceof TypeError ? 'Invalid AZURE_OPENAI_ENDPOINT in .env.' : error.message);
    process.exitCode = 1;
  }
}
