const form = document.querySelector('#chat-form');
const prompt = document.querySelector('#prompt');
const messages = document.querySelector('#messages');
const welcome = document.querySelector('#welcome');
const error = document.querySelector('#error');
const send = document.querySelector('#send');
const reset = document.querySelector('#reset');
const model = document.querySelector('#model');
let history = [];
let pending = false;
let ready = false;
let limits;

function showError(message) {
  error.textContent = message;
  error.hidden = false;
}

function addMessage(role, content, isPending = false) {
  const article = document.createElement('article');
  article.className = `message ${role}${isPending ? ' pending' : ''}`;
  const label = document.createElement('div');
  label.className = 'message-label';
  label.textContent = role === 'user' ? 'You' : 'Assistant';
  const text = document.createElement('div');
  text.className = 'message-content';
  text.textContent = content;
  article.append(label, text);
  messages.append(article);
  messages.scrollTop = messages.scrollHeight;
  return article;
}

function setPending(value) {
  pending = value;
  prompt.disabled = value;
  send.disabled = value || !ready;
  reset.disabled = value;
  send.textContent = value ? 'Thinking...' : 'Send \u2191';
  messages.setAttribute('aria-busy', String(value));
  document.querySelectorAll('[data-prompt]').forEach(button => { button.disabled = value || !ready; });
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  const content = prompt.value.trim();
  if (!content || pending || !ready) return;
  error.hidden = true;
  const next = [...history, { role: 'user', content }];
  if (next.length > limits.maxMessages ||
      next.reduce((sum, message) => sum + message.content.length, 0) > limits.maxCharacters) {
    showError('This conversation has reached its limit. Start a new chat or shorten your message.');
    return;
  }
  welcome.hidden = true;
  const userMessage = addMessage('user', content);
  const placeholder = addMessage('assistant', 'Thinking through your message...', true);
  prompt.value = '';
  setPending(true);
  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: next }),
      signal: AbortSignal.timeout(65000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'The request failed. Please try again.');
    if (typeof data.content !== 'string' || !data.content.trim()) {
      throw new Error('The server returned an empty response. Please try again.');
    }
    placeholder.classList.remove('pending');
    placeholder.querySelector('.message-content').textContent = data.content;
    if (data.truncated) {
      const note = document.createElement('div');
      note.className = 'message-note';
      note.textContent = 'Response reached the 512-token limit. Ask a focused follow-up for more.';
      placeholder.append(note);
    }
    history = [...next, { role: 'assistant', content: data.content }];
  } catch (failure) {
    userMessage.remove();
    placeholder.remove();
    prompt.value = content;
    welcome.hidden = history.length > 0;
    showError(failure.name === 'TimeoutError'
      ? 'The request timed out. Your message is restored; you can try again.'
      : failure instanceof TypeError || failure instanceof SyntaxError
        ? 'Could not reach the local server. Make sure it is running, then try again.'
        : failure.message);
  } finally {
    setPending(false);
    prompt.focus();
    messages.scrollTop = messages.scrollHeight;
  }
});

prompt.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

reset.addEventListener('click', () => {
  if (pending) return;
  history = [];
  messages.querySelectorAll('.message').forEach(message => message.remove());
  welcome.hidden = false;
  error.hidden = true;
  prompt.value = '';
  prompt.focus();
});

document.querySelectorAll('[data-prompt]').forEach(button => {
  button.addEventListener('click', () => {
    prompt.value = button.dataset.prompt;
    prompt.focus();
  });
});

async function initialize() {
  setPending(false);
  try {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error('Configuration unavailable.');
    limits = await response.json();
    model.textContent = limits.deployment;
    ready = true;
    setPending(false);
    prompt.focus();
  } catch {
    model.textContent = 'Disconnected';
    showError('Could not load the local server configuration. Restart the server and reload this page.');
  }
}

initialize();
