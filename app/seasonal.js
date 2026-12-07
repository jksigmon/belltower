// Seasonal dashboard banner. Dec 1 through Jan 10 (inclusive) swaps in the
// winter photo; any other date leaves the original desk photo alone. Loaded
// synchronously in <head> so the class is set before first paint and the
// right image is preloaded.
(function () {
  var d = new Date();
  var m = d.getMonth(), day = d.getDate();
  var winter = m === 11 || (m === 0 && day <= 10);
  var hero = winter ? 'portal-winter-hero' : 'portal-desk-hero';
  if (winter) document.documentElement.classList.add('winter');
  var l = document.createElement('link');
  l.rel = 'preload';
  l.as = 'image';
  l.href = '/images/' + hero + '.avif';
  l.type = 'image/avif';
  document.head.appendChild(l);
})();
