const params = new URLSearchParams(location.search);
const ref = params.get('ref') || '';
document.getElementById('ref').textContent = ref;

// Customer chose to email their photos instead of uploading them.
if (params.get('photos') === 'email') {
  const box = document.getElementById('email-photos');
  box.querySelectorAll('[data-ref]').forEach((el) => (el.textContent = ref));
  const subject = encodeURIComponent(`Photos for order ${ref}`);
  box.querySelector('a.btn').href = `mailto:Support@PSTAppraisal.ca?subject=${subject}`;
  box.hidden = false;
}
