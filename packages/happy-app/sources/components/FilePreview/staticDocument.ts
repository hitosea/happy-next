import {
    parseMarkdown,
    type MarkdownBlock,
    type MarkdownSpan,
} from '../markdown/parseMarkdown';

export function escapeHtml(value: string): string {
    return value.replace(
        /[&<>"']/g,
        (char) =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            })[char]!
    );
}

export function safeImageSource(url: string): boolean {
    return /^data:image\/(png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(url);
}

/** The background a document in dark mode paints before anything else can. */
export const DARK_DOCUMENT_BACKGROUND = '#202124';

/** Reading colors that override the author's own foreground, background and borders. */
function darkOverlay(): string {
    return `<style>html{color-scheme:dark!important}html,body,body *{color:#e5e7eb!important;background-color:${DARK_DOCUMENT_BACKGROUND}!important;background-image:none!important;border-color:#62666c!important;box-shadow:none!important;text-shadow:none!important}body pre,body code,body th{background-color:#303238!important}body img{background-color:transparent!important}</style>`;
}

/**
 * Dark palette for Markdown previews. Excludes rendered Mermaid SVG subtrees and expand controls
 * so Mermaid's native dark theme colors, node fills, and arrows remain intact.
 */
function markdownDarkOverlay(): string {
    return `<style>html{color-scheme:dark!important}html,body,body *:not(.mermaid-diagram):not(.mermaid-diagram *):not(.mermaid-expand):not(.mermaid-expand *){color:#e5e7eb!important;background-color:${DARK_DOCUMENT_BACKGROUND}!important;background-image:none!important;border-color:#62666c!important;box-shadow:none!important;text-shadow:none!important}body pre,body code,body th{background-color:#303238!important}body img{background-color:transparent!important}body .mermaid-block.mermaid-pending,body .mermaid-block.mermaid-rendered{background-color:#282a2e!important;border-color:#444850!important}body .mermaid-expand{background-color:#303238!important;border-color:#4b4f58!important;color:#d1d5db!important}</style>`;
}

/**
 * Appends markup to the end of an authored document, before its last `</body>` / `</html>`.
 * A document without a closing tag (a fragment) simply gets the markup appended.
 */
function appendToDocument(html: string, markup: string): string {
    const lower = html.toLowerCase();
    for (const tag of ['</body>', '</html>']) {
        const index = lower.lastIndexOf(tag);
        if (index !== -1)
            return `${html.slice(0, index)}${markup}${html.slice(index)}`;
    }
    return html + markup;
}

/**
 * An HTML file renders as authored — scripts, inline handlers and external resources all
 * work. The sandboxed frame is the boundary, not a sanitizer, so nothing is rewritten here.
 */
export function buildHtmlDocument(html: string, dark = false): string {
    return dark ? appendToDocument(html, darkOverlay()) : html;
}

function spans(
    items: MarkdownSpan[],
    options?: { preserveLineBreaks?: boolean }
): string {
    return items
        .map((item) => {
            if (item.imageUrl)
                return safeImageSource(item.imageUrl)
                    ? `<img src="${escapeHtml(item.imageUrl)}" alt="${escapeHtml(item.text)}">`
                    : `<span>${escapeHtml(item.text || '[image]')}</span>`;
            const isCode = item.styles.includes('code');
            let result = escapeHtml(item.text);
            if (options?.preserveLineBreaks && !isCode) {
                result = result.replace(/\n/g, '<br>');
            }
            const styles = {
                bold: 'strong',
                semibold: 'strong',
                italic: 'em',
                code: 'code',
                strikethrough: 'del',
                underline: 'u',
            };
            for (const style of item.styles)
                result = `<${styles[style]}>${result}</${styles[style]}>`;
            return item.url
                ? `<span title="${escapeHtml(item.url)}">${result}</span>`
                : result;
        })
        .join('');
}

const MARKDOWN_MERMAID_NONCE = 'happy-md-mermaid';
const MERMAID_EXPAND_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>';

export function extractMarkdownMermaidBlocks(markdown: string): string[] {
    const diagrams: string[] = [];
    for (const block of parseMarkdown(markdown)) {
        if (block.type === 'mermaid') {
            diagrams.push(block.content);
        }
    }
    return diagrams;
}

export function markdownHasMermaidBlocks(markdown: string): boolean {
    return extractMarkdownMermaidBlocks(markdown).length > 0;
}

function renderMarkdownBlocks(
    blocks: MarkdownBlock[],
    options?: { renderMermaid?: boolean; mermaidExpandable?: boolean }
): string {
    let mermaidIndex = 0;
    return blocks
        .map((block) => {
            switch (block.type) {
                case 'text':
                    return `<p>${spans(block.content)}</p>`;
                case 'header':
                    return `<h${block.level}>${spans(block.content)}</h${block.level}>`;
                case 'horizontal-rule':
                    return '<hr>';
                case 'code-block':
                    return `<pre><code>${escapeHtml(block.content)}</code></pre>`;
                case 'mermaid': {
                    const index = mermaidIndex++;
                    if (!options?.renderMermaid) {
                        return `<pre><code>${escapeHtml(block.content)}</code></pre>`;
                    }
                    const expandButton = options.mermaidExpandable
                        ? `<button type="button" class="mermaid-expand" aria-label="Expand diagram" hidden>${MERMAID_EXPAND_ICON}</button>`
                        : '';
                    return `<div class="mermaid-block mermaid-pending" data-mermaid-index="${index}">${expandButton}<div class="mermaid-diagram" hidden></div><pre class="mermaid-source" hidden><code>${escapeHtml(block.content)}</code></pre></div>`;
                }
                case 'list':
                    return `<ul>${block.items.map((item) => `<li style="margin-left:${Math.min(item.depth, 12) * 16}px">${spans(item.spans)}</li>`).join('')}</ul>`;
                case 'numbered-list':
                    return `<ol>${block.items.map((item) => `<li value="${item.number}" style="margin-left:${Math.min(item.depth, 12) * 16}px">${spans(item.spans)}</li>`).join('')}</ol>`;
                case 'blockquote':
                    return `<blockquote>${block.content.map((item) => `<p>${spans(item.spans)}</p>`).join('')}</blockquote>`;
                case 'image':
                    return safeImageSource(block.url)
                        ? `<img src="${escapeHtml(block.url)}" alt="${escapeHtml(block.alt)}">`
                        : `<p>${escapeHtml(block.alt || '[image]')}</p>`;
                case 'table':
                    return `<div class="table-scroll"><table><thead><tr>${block.headers.map((cell) => `<th>${spans(cell, { preserveLineBreaks: true })}</th>`).join('')}</tr></thead><tbody>${block.rows.map((row) => `<tr>${row.map((cell) => `<td>${spans(cell, { preserveLineBreaks: true })}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
                case 'options':
                    return `<ul>${block.items.map((item) => `<li>${escapeHtml(item.title)}</li>`).join('')}</ul>`;
            }
        })
        .join('');
}

export function markdownPreviewHtml(
    markdown: string,
    options?: { renderMermaid?: boolean; mermaidExpandable?: boolean }
): string {
    return renderMarkdownBlocks(parseMarkdown(markdown), options);
}

function buildMarkdownMermaidInitScript(
    dark: boolean,
    expandable: boolean
): string {
    const theme = dark ? 'dark' : 'default';
    return `(async function(){function showFallback(block,diagram,source,btn){block.classList.remove('mermaid-pending');block.classList.remove('mermaid-rendered');if(diagram)diagram.hidden=true;if(btn)btn.hidden=true;if(source)source.hidden=false;}function requestExpand(index){var payload={type:'preview-mermaid-expand',index:index};try{if(window.ReactNativeWebView&&window.ReactNativeWebView.postMessage){window.ReactNativeWebView.postMessage(JSON.stringify(payload));return;}}catch(_){}try{if(window.parent&&window.parent!==window){window.parent.postMessage(payload,'*');}}catch(_){}}var blocks=document.querySelectorAll('.mermaid-block');if(!window.mermaid){for(var k=0;k<blocks.length;k++){showFallback(blocks[k],blocks[k].querySelector('.mermaid-diagram'),blocks[k].querySelector('.mermaid-source'),blocks[k].querySelector('.mermaid-expand'));}return;}window.mermaid.initialize({startOnLoad:false,theme:'${theme}',securityLevel:'strict',fontFamily:'system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif'});for(var i=0;i<blocks.length;i++){var block=blocks[i];var diagram=block.querySelector('.mermaid-diagram');var source=block.querySelector('.mermaid-source');var btn=block.querySelector('.mermaid-expand');var codeEl=source&&source.querySelector('code');var code=codeEl?(codeEl.textContent||'').trim():'';if(!diagram||!source||!code){showFallback(block,diagram,source,btn);continue;}var idx=parseInt(block.getAttribute('data-mermaid-index')||String(i),10);var id='happy-md-mermaid-'+i;try{var rendered=await window.mermaid.render(id,code);var stray=document.getElementById('d'+id);if(stray&&stray.parentNode)stray.parentNode.removeChild(stray);if(!rendered||!rendered.svg){showFallback(block,diagram,source,btn);continue;}diagram.innerHTML=rendered.svg;var svg=diagram.querySelector('svg');if(!svg){showFallback(block,diagram,source,btn);continue;}svg.style.height='auto';svg.style.display='block';svg.style.margin='0 auto';block.classList.remove('mermaid-pending');block.classList.add('mermaid-rendered');diagram.hidden=false;source.hidden=true;if(${expandable ? 'true' : 'false'}){(function(targetIdx,targetDiagram,targetBtn){if(targetBtn){targetBtn.hidden=false;targetBtn.addEventListener('click',function(ev){ev.stopPropagation();requestExpand(targetIdx);});}targetDiagram.classList.add('mermaid-clickable');targetDiagram.addEventListener('click',function(){var sel=window.getSelection&&window.getSelection().toString();if(!sel)requestExpand(targetIdx);});})(idx,diagram,btn);}}catch(_){var strayErr=document.getElementById('d'+id);if(strayErr&&strayErr.parentNode)strayErr.parentNode.removeChild(strayErr);showFallback(block,diagram,source,btn);}}})();`;
}

/**
 * Markdown is serialized from the app's own parser, so its document keeps a restrictive CSP.
 * By default it runs no scripts; when `options.mermaidScript` is supplied and the document
 * contains Mermaid fences, only our nonce-gated offline Mermaid renderer script is permitted.
 */
export function buildMarkdownDocument(
    markdown: string,
    dark = false,
    options?: { mermaidScript?: string | null; mermaidExpandable?: boolean }
): string {
    const blocks = parseMarkdown(markdown);
    const hasMermaid = blocks.some((block) => block.type === 'mermaid');
    const enableMermaid = hasMermaid && Boolean(options?.mermaidScript);
    const mermaidExpandable = enableMermaid && Boolean(options?.mermaidExpandable);
    const body = renderMarkdownBlocks(blocks, {
        renderMermaid: enableMermaid,
        mermaidExpandable,
    });
    const csp = enableMermaid
        ? `default-src 'none'; script-src 'nonce-${MARKDOWN_MERMAID_NONCE}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`
        : `default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'`;
    const mermaidScripts = enableMermaid
        ? `<script nonce="${MARKDOWN_MERMAID_NONCE}">${options!.mermaidScript!.replace(/<\/script/gi, '<\\/script')}</script><script nonce="${MARKDOWN_MERMAID_NONCE}">${buildMarkdownMermaidInitScript(dark, mermaidExpandable)}</script>`
        : '';
    // The dark palette rides in the head, ahead of every element it styles. Carried at the end of
    // the body instead — which is where an authored HTML document has to put it — the document
    // paints light first and only repaints once the parser reaches it, and that first light frame
    // is the flash a reader in dark mode sees each time this opens.
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>
html{color-scheme:light;background:white;color:#202124;letter-spacing:0;-webkit-text-size-adjust:100%;text-size-adjust:100%}body{margin:0;padding:20px;overflow-wrap:anywhere;font:16px/1.6 system-ui,sans-serif}*{box-sizing:border-box}[hidden]{display:none!important}img{max-width:100%;height:auto}pre,.table-scroll{max-width:100%;overflow:auto}.table-scroll{margin:12px 0;-webkit-overflow-scrolling:touch}pre{background:#f3f4f5;padding:12px;border-radius:4px}code{font-family:monospace}table{border-collapse:collapse;width:max-content;font-size:14px;line-height:1.5}td,th{padding:8px 12px;border:1px solid #d9dcdf;text-align:left;vertical-align:top;white-space:nowrap}th{background:#f3f4f5;font-weight:600}blockquote{margin-left:0;padding-left:16px;border-left:3px solid #a4aaaf}h1{font-size:28px}h2{font-size:24px}h3{font-size:20px}hr{border:0;border-top:1px solid #d9dcdf}.mermaid-block.mermaid-pending{margin:12px 0;min-height:120px;border:1px solid #d9dcdf;border-radius:8px;background:#f8f9fa}.mermaid-block.mermaid-rendered{position:relative;margin:12px 0;padding:36px 12px 12px;border:1px solid #d9dcdf;border-radius:8px;background:#f8f9fa;overflow-x:auto;-webkit-overflow-scrolling:touch}.mermaid-expand{position:absolute;top:8px;right:8px;width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;border:1px solid #d9dcdf;border-radius:6px;background:rgba(255,255,255,.88);color:#5f6368;cursor:pointer;padding:0;z-index:1}.mermaid-diagram.mermaid-clickable{cursor:pointer}.mermaid-diagram svg{max-width:100%;height:auto;display:block;margin:0 auto}
</style>${dark ? markdownDarkOverlay() : ''}</head><body>${body}${mermaidScripts}</body></html>`;
}

export function buildSvgDocument(
    base64: string,
    dark: boolean,
    zoom: number
): string {
    if (!/^[a-z0-9+/=\s]*$/i.test(base64)) throw new Error('Invalid SVG data');
    const scale = Math.max(0.5, Math.min(4, zoom));
    return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"><style>html,body{margin:0;min-height:100%;background:${dark ? '#202124' : '#ffffff'}}img{display:block;width:${scale * 100}vw;height:${scale * 100}vh;object-fit:contain}</style></head><body><img alt="SVG" src="data:image/svg+xml;base64,${base64}"></body></html>`;
}
