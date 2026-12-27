// The common set (36 languages) plus the few registered below, not the full ~190: the
// full import registers every grammar at startup, ~75ms against ~19ms. A fence in a language
// outside it renders plain, the same as one in a language highlight.js has never had.
// Registered here once, so a fence reads the same in the TUI and on the page.
import hljs from 'highlight.js/lib/common';
import dockerfile from 'highlight.js/lib/languages/dockerfile';
import openscad from 'highlight.js/lib/languages/openscad';
import powershell from 'highlight.js/lib/languages/powershell';

// Outside the common set; 11KB together, a small fraction of what the common set costs at startup.
hljs.registerLanguage('dockerfile', dockerfile);
hljs.registerLanguage('openscad', openscad);
hljs.registerLanguage('powershell', powershell);

export { hljs };
