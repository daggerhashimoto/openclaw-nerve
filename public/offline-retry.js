// Keep the failed navigation's path, query and fragment, even on a deep link.
document.getElementById('retry')?.addEventListener('click', (event) => {
  event.preventDefault();
  window.location.reload();
});
