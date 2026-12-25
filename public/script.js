document.addEventListener("DOMContentLoaded", () => {
  const menu = document.querySelector(".menu");
  const nav = document.querySelector("#nav");

  const closeMenu = (returnFocus = false) => {
    if (!menu || !nav) return;
    nav.classList.remove("open");
    menu.setAttribute("aria-expanded", "false");
    menu.setAttribute("aria-label", "Open navigation menu");
    if (returnFocus) menu.focus();
  };

  if (menu && nav) {
    menu.addEventListener("click", () => {
      const open = menu.getAttribute("aria-expanded") === "true";
      menu.setAttribute("aria-expanded", String(!open));
      menu.setAttribute("aria-label", open ? "Open navigation menu" : "Close navigation menu");
      nav.classList.toggle("open", !open);
      if (!open) {
        const firstLink = nav.querySelector("a");
        if (firstLink) firstLink.focus();
      }
    });

    nav.querySelectorAll("a").forEach(link => {
      link.addEventListener("click", () => closeMenu());
    });

    document.addEventListener("keydown", event => {
      if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
        closeMenu(true);
      }
    });

    document.addEventListener("click", event => {
      if (menu.getAttribute("aria-expanded") === "true" &&
          !nav.contains(event.target) && !menu.contains(event.target)) {
        closeMenu();
      }
    });
  }

  document.querySelectorAll("[data-year]").forEach(element => {
    element.textContent = new Date().getFullYear();
  });

  const revealSelectors = [
    ".page-hero > .wrap",
    ".heritage-inner",
    ".section-head",
    ".faq-intro",
    ".visit-intro",
    ".benefit-list > *",
    ".tiles > *",
    ".steps > *",
    ".pathway-grid > *",
    ".role-grid > *",
    ".timeline > *",
    ".faq > details",
    ".visit-grid > *",
    ".meeting-summary-item",
    ".venue-photo",
    ".meetings-venue-layout",
    ".countdown-card",
    ".events-calendar-shell",
    ".events-visit-cta",
    ".event-info-card",
    ".event-detail-hero__content",
    ".two-col > .copy",
    ".callout > *",
    ".benefits-real-life-grid > *",
    ".free-visit-reassurance-grid > *",
    ".free-visit-steps > *"
  ];

  const revealItems = new Set(document.querySelectorAll(".reveal"));

  revealSelectors.forEach(selector => {
    document.querySelectorAll(selector).forEach(element => revealItems.add(element));
  });

  const staggerSelectors = [
    ".benefit-list > *",
    ".tiles > *",
    ".steps > *",
    ".pathway-grid > *",
    ".role-grid > *",
    ".timeline > *",
    ".faq > details",
    ".visit-grid > *",
    ".meeting-summary-item",
    ".parking-photo-grid > *",
    ".free-visit-reassurance-grid > *",
    ".free-visit-steps > *"
  ];

  const staggerItems = new Set();

  staggerSelectors.forEach(selector => {
    document.querySelectorAll(selector).forEach(element => staggerItems.add(element));
  });

  const delays = new Map();

  revealItems.forEach(element => {
    element.classList.add("reveal");

    if (staggerItems.has(element)) {
      const parent = element.parentElement;
      const index = delays.get(parent) || 0;
      element.style.transitionDelay = `${(index % 4) * 90}ms`;
      delays.set(parent, index + 1);
    }
  });

  const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if ("IntersectionObserver" in window && !reduceMotion && revealItems.size) {
    document.documentElement.classList.add("has-reveal");

    const observer = new IntersectionObserver(entries => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.12, rootMargin: "0px 0px -35px 0px" });

    revealItems.forEach(element => observer.observe(element));
  } else {
    revealItems.forEach(element => element.classList.add("is-visible"));
  }


});