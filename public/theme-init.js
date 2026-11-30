// Applies the saved theme and sidebar state before the stylesheet loads, so the page does not flash.
// Kept as a file (not an inline script) because the Content-Security-Policy allows scripts from this origin only.
(function () {
  var match = document.cookie.match(/(?:^|;\s*)vb_theme=([^;]+)/);
  var theme = match ? decodeURIComponent(match[1]) : '';
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  var sidebarMatch = document.cookie.match(/(?:^|;\s*)vb_sidebar=([^;]+)/);
  var sidebar = sidebarMatch ? decodeURIComponent(sidebarMatch[1]) : '';
  if (sidebar === 'collapsed' || sidebar === 'expanded') document.documentElement.dataset.sidebar = sidebar;
}());
