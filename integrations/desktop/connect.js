const params = new URLSearchParams(location.search);
const field = document.querySelector('#server');
field.value = params.get('origin') || '';
const message = document.querySelector('[role=status]');
if (params.has('invalid')) {
  message.textContent = 'Check the server address and try again.';
  field.setAttribute('aria-invalid', 'true');
} else if (params.has('offline')) {
  document.querySelector('h1').textContent = 'Can’t reach Nerve';
  message.textContent = 'Check your connection. Retrying in 10 seconds.';
  document.querySelector('button').textContent = 'Retry now';
  const retry = setTimeout(() => document.querySelector('form').requestSubmit(), 10000);
  field.addEventListener('input', () => {
    clearTimeout(retry);
    message.textContent = 'Connect to a different server or retry this address.';
    document.querySelector('button').textContent = 'Connect';
  }, { once: true });
}
