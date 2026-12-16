document.addEventListener('click', event => {
  const link = event.target.closest('a[href]');
  if (!link) return;

  const href = (link.getAttribute('href') || '').trim().toLowerCase();
  let eventName = '';
  if (href.startsWith('tel:')) eventName = 'phone_click';
  else if (href.startsWith('mailto:')) eventName = 'email_click';
  if (!eventName) return;

  const location = link.closest('footer') ? 'footer'
    : link.closest('header') ? 'header'
    : link.closest('main') ? 'main_content'
    : 'other';

  window.dataLayer = window.dataLayer || [];
  window.dataLayer.push({
    event: eventName,
    link_location: location,
    page_path: window.location.pathname
  });
});
