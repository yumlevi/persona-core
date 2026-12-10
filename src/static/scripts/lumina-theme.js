// lumina-theme.js — applies the stored Lumina display variant before first paint.
// Loaded in <head> without defer so the page never flashes the grey base first.
// Preference: localStorage "lumina:oled" (JSON true/false). Defaults to true (OLED black).
// ?oled=1 or ?oled=0 in the address sets it. lumina.js flips it from the button beside the profile button and from the command palette.
(() => {
  try {
    const q = new URLSearchParams(location.search).get('oled');
    if (q === '1' || q === '0') localStorage.setItem('lumina:oled', q === '1' ? 'true' : 'false');
    const raw = localStorage.getItem('lumina:oled');
    if (raw !== 'false' && raw !== '0') document.documentElement.classList.add('lumina-oled');
  } catch { document.documentElement.classList.add('lumina-oled'); }
})();
