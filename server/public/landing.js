// The landing page: old links to the app (/#/run/…) still work, and the menu on small screens.
{
  if (location.hash.startsWith('#/')) location.replace(`/app${location.hash}`);

  const menu = document.getElementById('menu');
  const links = document.getElementById('links');
  const close = () => { menu.setAttribute('aria-expanded', 'false'); links.classList.remove('open'); };
  menu.addEventListener('click', () => {
    const open = menu.getAttribute('aria-expanded') !== 'true';
    menu.setAttribute('aria-expanded', String(open));
    links.classList.toggle('open', open);
  });
  links.addEventListener('click', (e) => { if (e.target.closest('a')) close(); });
  document.getElementById('year').textContent = new Date().getFullYear();
}
