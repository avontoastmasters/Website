(() => {
  'use strict';

  const page = document.querySelector('.free-visit-page');
  if (!page) return;

  const selectors = [
    '.free-visit-hero-copy',
    '.free-visit-hero-card',
    '.free-visit-reassurance-grid > div',
    '.free-visit-content > .eyebrow',
    '.free-visit-content > h2',
    '.free-visit-content > p',
    '.free-visit-steps article',
    '.free-visit-details',
    '.venue-photo-section .section-head',
    '.meetings-venue-layout',
    '.parking-photo-heading',
    '.parking-photo-grid figure',
    '.parking-directions',
    '#guest-enquiry .free-visit-form-wrap > div',
    '#guest-enquiry .contact-form-card'
  ];

  const delays = new Map();

  page.querySelectorAll(selectors.join(',')).forEach(element => {
    element.classList.add('reveal');

    if (element.matches(
      '.free-visit-reassurance-grid > div, .free-visit-steps article, .parking-photo-grid figure'
    )) {
      const parent = element.parentElement;
      const index = delays.get(parent) || 0;
      element.style.transitionDelay = `${(index % 4) * 90}ms`;
      delays.set(parent, index + 1);
    }
  });
})();
