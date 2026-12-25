document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('visit-contact-form');
  if (!form) return;

  const status = document.getElementById('contact-form-status');
  const submit = form.querySelector('button[type="submit"]');
  const phone = document.getElementById('contact-phone');
  const phoneError = 'Please enter numbers only in the phone number field. Do not use letters, spaces or symbols.';

  function validatePhone(showMessage = false) {
    const invalid = phone.value !== '' && !/^[0-9]+$/.test(phone.value);
    phone.setCustomValidity(invalid ? phoneError : '');

    if (invalid && showMessage) {
      status.textContent = phoneError;
      status.className = 'contact-form-status is-error';
    } else if (!invalid && status.textContent === phoneError) {
      status.textContent = '';
      status.className = 'contact-form-status';
    }

    return !invalid;
  }

  phone.addEventListener('input', () => validatePhone(true));
  phone.addEventListener('blur', () => validatePhone(true));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    status.textContent = '';
    status.className = 'contact-form-status';

    if (!validatePhone(true) || !form.reportValidity()) return;

    const data = new FormData(form);
    const token = data.get('cf-turnstile-response');
    if (!token) {
      status.textContent = 'Please complete the Cloudflare security check before sending.';
      status.classList.add('is-error');
      return;
    }

    const payload = Object.fromEntries(data.entries());
    submit.disabled = true;
    submit.textContent = 'Sending…';

    try {
      const response = await fetch('/api/contact', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'same-origin'
      });
      const result = await response.json();

      if (!response.ok || !result.success) {
        throw new Error(result.message || 'We could not send your message. Please try again.');
      }

      form.reset();
      phone.setCustomValidity('');
      if (window.turnstile) window.turnstile.reset();
      window.dataLayer = window.dataLayer || [];
      const isGuestVisit = window.location.pathname === '/free-visit';
      const formName = isGuestVisit ? 'guest_visit_enquiry' : 'general_contact';
      window.dataLayer.push({
        event: 'generate_lead',
        form_name: formName,
        page_path: window.location.pathname
      });
      window.dataLayer.push({
        event: isGuestVisit ? 'guest_visit_enquiry_submitted' : 'contact_form_submitted',
        form_name: formName,
        page_path: window.location.pathname
      });
      status.textContent = result.message;
      status.classList.add('is-success');
    } catch (error) {
      status.textContent = error.message || 'Something went wrong. Please try again.';
      status.classList.add('is-error');
      if (window.turnstile) window.turnstile.reset();
    } finally {
      submit.disabled = false;
      submit.innerHTML = 'Send message <span aria-hidden="true">→</span>';
    }
  });
});
