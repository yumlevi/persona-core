// Turning a stored version into the page shown in the preview frame.
// Whatever the kind, the page gets a Content-Security-Policy that stops it
// loading anything from the network or calling Spore's own API. The frame it
// runs in is sandboxed without same-origin, so it has no cookies either.

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; form-action 'none'; base-uri 'none'";
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${CSP}">`;

const esc = s => String(s ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

/** Small markdown subset for documents. Everything is escaped first; no raw HTML passes through. */
function markdown(src) {
  const inline = t => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
  const out = [];
  const lines = String(src).replace(/\r\n?/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^```/.test(l)) {
      const buf = [];
      while (++i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i]);
      out.push(`<pre><code>${esc(buf.join('\n'))}</code></pre>`);
    } else if (/^#{1,4} /.test(l)) {
      const n = l.match(/^#+/)[0].length;
      out.push(`<h${n}>${inline(l.slice(n + 1))}</h${n}>`);
    } else if (/^\|/.test(l)) {
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) rows.push(lines[i++]);
      i--;
      const cells = r => r.replace(/^\||\|\s*$/g, '').split('|').map(c => c.trim());
      const hasRule = rows[1] && /^[\s|:-]+$/.test(rows[1]);
      const head = hasRule ? cells(rows[0]) : null;
      const body = rows.slice(hasRule ? 2 : 0).map(cells);
      out.push(`<table>${head ? `<thead><tr>${head.map(h => `<th>${inline(h)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    } else if (/^\s*[-*] /.test(l)) {
      const items = [];
      while (i < lines.length && /^\s*[-*] /.test(lines[i])) items.push(lines[i++].replace(/^\s*[-*] /, ''));
      i--;
      out.push(`<ul>${items.map(t => `<li>${inline(t)}</li>`).join('')}</ul>`);
    } else if (/^\s*\d+[.)] /.test(l)) {
      const items = [];
      while (i < lines.length && /^\s*\d+[.)] /.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+[.)] /, ''));
      i--;
      out.push(`<ol>${items.map(t => `<li>${inline(t)}</li>`).join('')}</ol>`);
    } else if (/^> ?/.test(l)) {
      const items = [];
      while (i < lines.length && /^> ?/.test(lines[i])) items.push(lines[i++].replace(/^> ?/, ''));
      i--;
      out.push(`<blockquote>${items.map(inline).join('<br>')}</blockquote>`);
    } else if (/^(-{3,}|\*{3,})\s*$/.test(l)) {
      out.push('<hr>');
    } else if (l.trim()) {
      const para = [l];
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(#{1,4} |```|\||\s*[-*] |\s*\d+[.)] |> ?)/.test(lines[i + 1])) para.push(lines[++i]);
      out.push(`<p>${para.map(inline).join('<br>')}</p>`);
    }
  }
  return out.join('\n');
}

const DOC_CSS = `
  :root{color-scheme:dark}
  body{margin:0;background:#0e0e13;color:rgba(243,243,247,.8);font:14px/1.7 Inter,system-ui,sans-serif;-webkit-font-smoothing:antialiased}
  main{max-width:680px;margin:0 auto;padding:36px 34px 60px}
  h1{font-size:24px;font-weight:600;letter-spacing:-.02em;color:#fff;margin:0 0 6px}
  h2{font-size:16px;font-weight:600;color:#fff;margin:30px 0 8px}
  h3,h4{font-size:14px;color:#fff;margin:22px 0 6px}
  p{margin:0 0 12px} strong{color:#fff;font-weight:500}
  ul,ol{margin:0 0 14px;padding-left:20px} li{margin:3px 0}
  blockquote{margin:0 0 14px;padding:2px 14px;border-left:2px solid rgba(255,255,255,.14);color:rgba(243,243,247,.6)}
  hr{border:0;border-top:1px solid rgba(255,255,255,.08);margin:22px 0}
  code{font:12.5px 'IBM Plex Mono',ui-monospace,monospace;background:rgba(255,255,255,.06);padding:1px 5px;border-radius:5px;color:#e6e7f2}
  pre{background:#16161d;border:1px solid rgba(255,255,255,.08);border-radius:10px;padding:12px 14px;overflow:auto;margin:0 0 16px}
  pre code{background:none;padding:0;font-size:12px;line-height:1.6}
  table{width:100%;border-collapse:collapse;margin:4px 0 16px;font-size:13px}
  th{text-align:left;font-weight:500;color:rgba(243,243,247,.5);font-size:11.5px;padding:7px 10px;border-bottom:1px solid rgba(255,255,255,.1)}
  td{padding:8px 10px;border-bottom:1px solid rgba(255,255,255,.06)}
  main>p:first-of-type{color:rgba(243,243,247,.5);font-size:12.5px}`;

/** The policy goes first in the document so nothing the artifact contains can load before it applies. */
function withPolicy(html) {
  const text = String(html);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(text);
  return doctype ? `${doctype[0]}${CSP_META}${text.slice(doctype[0].length)}` : `<!doctype html>${CSP_META}${text}`;
}

function renderPage(kind, content, title) {
  if (kind === 'doc') {
    return `<!doctype html>${CSP_META}<html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${DOC_CSS}</style></head><body><main>${markdown(content)}</main></body></html>`;
  }
  if (kind === 'svg') {
    // The drawing sits in its own page; it is never put into the app's own document.
    return `<!doctype html>${CSP_META}<html><head><meta charset="utf-8"><title>${esc(title)}</title><style>html,body{height:100%;margin:0;background:#0e0e13}body{display:grid;place-items:center}svg{max-width:100%;max-height:100vh;height:auto}</style></head><body>${String(content).replace(/^\s*<\?xml[^>]*\?>/i, '')}</body></html>`;
  }
  return withPolicy(content);
}

module.exports = { renderPage, markdown, CSP, CSP_META };
