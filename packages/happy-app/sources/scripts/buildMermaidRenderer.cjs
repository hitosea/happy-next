const fs = require('node:fs');
const path = require('node:path');

const CLIENT_SCRIPT = `
(function () {
    var viewport = document.getElementById('viewport');
    var stage = document.getElementById('stage');
    var renderSeq = 0;
    var currentMode = 'inline';
    var initializedTheme = null;
    var lastRenderedSignature = null;
    var lastReportedZoom = -1;
    var lastMaxInlineHeight = 0;
    var lastInlineVw = 0;

    var state = {
        svgW: 0,
        svgH: 0,
        fitScale: 1,
        scale: 1,
        renderedScale: 1,
        minScale: 0.25,
        maxScale: 8,
        tx: 0,
        ty: 0
    };
    var crispTimer = null;

    function post(payload) {
        try {
            if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
                window.ReactNativeWebView.postMessage(JSON.stringify(payload));
            }
        } catch (_) {}
    }

    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    function reportZoom(force) {
        if (currentMode !== 'fullscreen' || state.fitScale <= 0) return;
        var pct = Math.max(1, Math.round((state.scale / state.fitScale) * 100));
        if (force || pct !== lastReportedZoom) {
            lastReportedZoom = pct;
            post({ type: 'zoom', scale: pct });
        }
    }

    function commitCrispScale() {
        if (currentMode !== 'fullscreen' || state.svgW <= 0 || state.svgH <= 0) return;
        var svg = stage.querySelector('svg');
        if (!svg) return;
        var w = Math.max(1, state.svgW * state.scale);
        var h = Math.max(1, state.svgH * state.scale);
        svg.setAttribute('width', w.toFixed(2));
        svg.setAttribute('height', h.toFixed(2));
        svg.style.maxWidth = 'none';
        svg.style.width = w.toFixed(2) + 'px';
        svg.style.height = h.toFixed(2) + 'px';
        state.renderedScale = state.scale;
        stage.style.transition = 'none';
        stage.style.transform = 'translate3d(' + state.tx.toFixed(2) + 'px, ' + state.ty.toFixed(2) + 'px, 0)';
    }

    function scheduleCrispCommit(delayMs) {
        if (crispTimer) clearTimeout(crispTimer);
        crispTimer = setTimeout(function () {
            crispTimer = null;
            commitCrispScale();
        }, delayMs);
    }

    function applyTransform(animate) {
        var relScale = state.renderedScale > 0 ? state.scale / state.renderedScale : 1;
        stage.style.transition = animate ? 'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none';
        stage.style.transform =
            'translate3d(' + state.tx.toFixed(2) + 'px, ' + state.ty.toFixed(2) + 'px, 0) scale(' + relScale.toFixed(4) + ')';
        reportZoom(false);
        if (animate) {
            scheduleCrispCommit(200);
        }
    }

    function computeFit(animate) {
        if (currentMode !== 'fullscreen' || state.svgW <= 0 || state.svgH <= 0) return;
        var vw = window.innerWidth || document.documentElement.clientWidth || 320;
        var vh = window.innerHeight || document.documentElement.clientHeight || 480;
        var sidePad = 24;
        var topPad = 24;
        var bottomPad = 80;
        var availW = Math.max(32, vw - sidePad * 2);
        var availH = Math.max(32, vh - topPad - bottomPad);
        var fit = Math.min(availW / state.svgW, availH / state.svgH, 2.5);
        if (!Number.isFinite(fit) || fit <= 0) fit = 1;
        state.fitScale = fit;
        state.minScale = Math.min(fit * 0.5, 0.25);
        state.maxScale = Math.max(fit * 8, 8);
        state.scale = fit;
        state.tx = sidePad + (availW - state.svgW * fit) / 2;
        state.ty = topPad + (availH - state.svgH * fit) / 2;
        if (animate) {
            applyTransform(true);
        } else {
            commitCrispScale();
        }
        reportZoom(true);
    }

    function zoomAround(nextScale, pivotX, pivotY, animate) {
        if (currentMode !== 'fullscreen' || state.svgW <= 0 || state.svgH <= 0) return;
        var clamped = clamp(nextScale, state.minScale, state.maxScale);
        var cx = (pivotX - state.tx) / state.scale;
        var cy = (pivotY - state.ty) / state.scale;
        state.scale = clamped;
        state.tx = pivotX - cx * clamped;
        state.ty = pivotY - cy * clamped;
        applyTransform(animate);
    }

    function parseSvgSize(svg) {
        var vb = svg.getAttribute('viewBox');
        if (vb) {
            var parts = vb.trim().split(/[\\s,]+/).map(Number);
            if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3]) && parts[2] > 0 && parts[3] > 0) {
                return { width: parts[2], height: parts[3] };
            }
        }
        var attrW = parseFloat(svg.getAttribute('width') || '');
        var attrH = parseFloat(svg.getAttribute('height') || '');
        if (Number.isFinite(attrW) && Number.isFinite(attrH) && attrW > 0 && attrH > 0) {
            return { width: attrW, height: attrH };
        }
        var rect = svg.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
            return { width: rect.width, height: rect.height };
        }
        return { width: 320, height: 200 };
    }

    function cleanupMermaidTemp(id) {
        var stray = document.getElementById('d' + id);
        if (stray && stray.parentNode) {
            stray.parentNode.removeChild(stray);
        }
    }

    function layoutInlineSvg() {
        if (currentMode !== 'inline' || state.svgW <= 0 || state.svgH <= 0) return;
        var svg = stage.querySelector('svg');
        if (!svg) return;
        var vw = window.innerWidth || document.documentElement.clientWidth || 320;
        lastInlineVw = vw;
        var availW = Math.max(80, vw - 24);
        var displayScale = Math.min(1, availW / state.svgW);
        var displayW = Math.max(1, Math.round(state.svgW * displayScale));
        var displayH = Math.max(1, Math.round(state.svgH * displayScale));
        svg.setAttribute('width', String(displayW));
        svg.setAttribute('height', String(displayH));
        svg.style.maxWidth = 'none';
        svg.style.width = displayW + 'px';
        svg.style.height = displayH + 'px';
        svg.style.display = 'block';
        svg.style.margin = '0 auto';
        var measuredH = displayH + 24;
        post({
            type: 'rendered',
            width: displayW,
            height: Math.max(96, measuredH),
            clipped: lastMaxInlineHeight > 0 && measuredH > lastMaxInlineHeight,
            svgWidth: Math.round(state.svgW),
            svgHeight: Math.round(state.svgH)
        });
    }

    async function renderDiagram(cmd) {
        var seq = ++renderSeq;
        currentMode = cmd.mode === 'fullscreen' ? 'fullscreen' : 'inline';
        document.body.dataset.mode = currentMode;
        lastMaxInlineHeight = typeof cmd.maxInlineHeight === 'number' && cmd.maxInlineHeight > 0 ? cmd.maxInlineHeight : 0;

        var bg = typeof cmd.backgroundColor === 'string' && cmd.backgroundColor ? cmd.backgroundColor : 'transparent';
        document.documentElement.style.backgroundColor = bg;
        document.body.style.backgroundColor = bg;

        var theme = cmd.theme === 'dark' ? 'dark' : 'default';
        var code = typeof cmd.code === 'string' ? cmd.code : '';
        var signature = currentMode + '\\u0000' + theme + '\\u0000' + code;
        if (signature === lastRenderedSignature && stage.querySelector('svg')) {
            if (currentMode === 'inline') {
                layoutInlineSvg();
            }
            return;
        }
        var id = 'happy-mermaid-' + seq + '-' + Date.now();

        try {
            if (!window.mermaid) {
                throw new Error('Mermaid engine unavailable');
            }
            if (initializedTheme !== theme) {
                window.mermaid.initialize({
                    startOnLoad: false,
                    theme: theme,
                    securityLevel: 'strict',
                    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif'
                });
                initializedTheme = theme;
            }
            var rendered = await window.mermaid.render(id, code);
            if (seq !== renderSeq) return;
            cleanupMermaidTemp(id);
            lastRenderedSignature = signature;

            stage.style.transition = 'none';
            stage.style.transform = 'none';
            stage.innerHTML = rendered && rendered.svg ? rendered.svg : '';
            var svg = stage.querySelector('svg');
            if (!svg) {
                throw new Error('Mermaid returned empty SVG');
            }

            var size = parseSvgSize(svg);
            state.svgW = size.width;
            state.svgH = size.height;

            if (currentMode === 'fullscreen') {
                svg.setAttribute('width', String(size.width));
                svg.setAttribute('height', String(size.height));
                svg.style.maxWidth = 'none';
                svg.style.width = size.width + 'px';
                svg.style.height = size.height + 'px';
                svg.style.display = 'block';
                requestAnimationFrame(function () {
                    if (seq !== renderSeq) return;
                    computeFit(false);
                    post({
                        type: 'rendered',
                        width: Math.ceil(size.width),
                        height: Math.ceil(size.height),
                        clipped: false
                    });
                });
            } else {
                requestAnimationFrame(function () {
                    if (seq !== renderSeq) return;
                    layoutInlineSvg();
                });
            }
        } catch (err) {
            if (seq !== renderSeq) return;
            cleanupMermaidTemp(id);
            lastRenderedSignature = null;
            stage.innerHTML = '';
            post({
                type: 'error',
                message: err && err.message ? String(err.message) : String(err)
            });
        }
    }

    function handleCommand(cmd) {
        if (!cmd || typeof cmd !== 'object') return;
        if (cmd.type === 'render') {
            renderDiagram(cmd);
            return;
        }
        if (currentMode !== 'fullscreen') return;
        var vw = window.innerWidth || 320;
        var vh = window.innerHeight || 480;
        if (cmd.type === 'zoomIn') {
            zoomAround(state.scale * 1.35, vw / 2, vh / 2, true);
        } else if (cmd.type === 'zoomOut') {
            zoomAround(state.scale / 1.35, vw / 2, vh / 2, true);
        } else if (cmd.type === 'resetZoom') {
            computeFit(true);
        }
    }

    window.__happyMermaidCommand = handleCommand;

    function onMessage(event) {
        try {
            var raw = event && event.data;
            var parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
            handleCommand(parsed);
        } catch (_) {}
    }
    window.addEventListener('message', onMessage);
    document.addEventListener('message', onMessage);

    // Touch handling: inline tap-to-open & fullscreen pan/pinch/double-tap
    var gesture = {
        mode: 'none',
        startX: 0,
        startY: 0,
        startTx: 0,
        startTy: 0,
        startTime: 0,
        moved: false,
        pinchStartDist: 0,
        pinchStartScale: 1,
        pinchAnchorX: 0,
        pinchAnchorY: 0,
        lastTapTime: 0,
        lastTapX: 0,
        lastTapY: 0
    };

    function touchDist(t1, t2) {
        var dx = t2.clientX - t1.clientX;
        var dy = t2.clientY - t1.clientY;
        return Math.hypot(dx, dy);
    }

    viewport.addEventListener('touchstart', function (e) {
        if (currentMode === 'inline') {
            if (e.touches.length === 1) {
                gesture.mode = 'inline-tap';
                gesture.startX = e.touches[0].clientX;
                gesture.startY = e.touches[0].clientY;
                gesture.startTime = Date.now();
                gesture.moved = false;
            } else {
                gesture.mode = 'none';
            }
            return;
        }

        if (e.touches.length === 1) {
            var t = e.touches[0];
            gesture.mode = 'pan';
            gesture.startX = t.clientX;
            gesture.startY = t.clientY;
            gesture.startTx = state.tx;
            gesture.startTy = state.ty;
            gesture.startTime = Date.now();
            gesture.moved = false;
        } else if (e.touches.length === 2) {
            e.preventDefault();
            var t1 = e.touches[0];
            var t2 = e.touches[1];
            var midX = (t1.clientX + t2.clientX) / 2;
            var midY = (t1.clientY + t2.clientY) / 2;
            gesture.mode = 'pinch';
            gesture.moved = true;
            gesture.pinchStartDist = Math.max(1, touchDist(t1, t2));
            gesture.pinchStartScale = state.scale;
            gesture.pinchAnchorX = (midX - state.tx) / state.scale;
            gesture.pinchAnchorY = (midY - state.ty) / state.scale;
        }
    }, { passive: false });

    viewport.addEventListener('touchmove', function (e) {
        if (currentMode === 'inline') {
            if (gesture.mode === 'inline-tap' && e.touches.length === 1) {
                var dx0 = e.touches[0].clientX - gesture.startX;
                var dy0 = e.touches[0].clientY - gesture.startY;
                if (Math.hypot(dx0, dy0) > 10) {
                    gesture.moved = true;
                }
            }
            return;
        }

        e.preventDefault();
        if (gesture.mode === 'pan' && e.touches.length === 1) {
            var t = e.touches[0];
            var dx = t.clientX - gesture.startX;
            var dy = t.clientY - gesture.startY;
            if (Math.hypot(dx, dy) > 4) {
                gesture.moved = true;
            }
            state.tx = gesture.startTx + dx;
            state.ty = gesture.startTy + dy;
            applyTransform(false);
        } else if (gesture.mode === 'pinch' && e.touches.length === 2) {
            var t1 = e.touches[0];
            var t2 = e.touches[1];
            var dist = Math.max(1, touchDist(t1, t2));
            var midX = (t1.clientX + t2.clientX) / 2;
            var midY = (t1.clientY + t2.clientY) / 2;
            var nextScale = clamp(gesture.pinchStartScale * (dist / gesture.pinchStartDist), state.minScale, state.maxScale);
            state.scale = nextScale;
            state.tx = midX - gesture.pinchAnchorX * nextScale;
            state.ty = midY - gesture.pinchAnchorY * nextScale;
            applyTransform(false);
        }
    }, { passive: false });

    viewport.addEventListener('touchend', function (e) {
        if (currentMode === 'inline') {
            if (gesture.mode === 'inline-tap' && !gesture.moved && Date.now() - gesture.startTime < 450) {
                post({ type: 'tap' });
            }
            gesture.mode = 'none';
            return;
        }

        if (gesture.mode === 'pinch' && e.touches.length === 1) {
            var rem = e.touches[0];
            gesture.mode = 'pan';
            gesture.startX = rem.clientX;
            gesture.startY = rem.clientY;
            gesture.startTx = state.tx;
            gesture.startTy = state.ty;
            gesture.moved = true;
            return;
        }

        if (gesture.mode === 'pan' && !gesture.moved && e.touches.length === 0) {
            var now = Date.now();
            var dt = now - gesture.lastTapTime;
            var tapDist = Math.hypot(gesture.startX - gesture.lastTapX, gesture.startY - gesture.lastTapY);
            if (dt > 0 && dt < 300 && tapDist < 32) {
                gesture.lastTapTime = 0;
                if (state.scale > state.fitScale * 1.15) {
                    computeFit(true);
                } else {
                    zoomAround(Math.min(state.maxScale, state.fitScale * 2.2), gesture.startX, gesture.startY, true);
                }
            } else {
                gesture.lastTapTime = now;
                gesture.lastTapX = gesture.startX;
                gesture.lastTapY = gesture.startY;
            }
        }

        if (e.touches.length === 0) {
            var wasPinch = gesture.mode === 'pinch';
            gesture.mode = 'none';
            if (wasPinch || Math.abs(state.scale - state.renderedScale) > 0.01) {
                scheduleCrispCommit(40);
            }
        }
    }, { passive: true });

    window.addEventListener('resize', function () {
        if (currentMode === 'fullscreen') {
            computeFit(false);
        } else if (currentMode === 'inline') {
            var vw = window.innerWidth || document.documentElement.clientWidth || 0;
            if (vw > 0 && Math.abs(vw - lastInlineVw) > 2) {
                layoutInlineSvg();
            }
        }
    });

    post({ type: 'ready' });
})();
`;

module.exports = function buildMermaidRenderer() {
    const root = path.resolve(__dirname, '../..');
    const mermaidMinPath = require.resolve('mermaid/dist/mermaid.min.js', {
        paths: [root],
    });
    const mermaidJs = fs.readFileSync(mermaidMinPath, 'utf8');
    const safeMermaidJs = mermaidJs.replace(/<\/script/gi, '<\\/script');
    const safeClientScript = CLIENT_SCRIPT.replace(/<\/script/gi, '<\\/script');

    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-happy-mermaid'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><style>
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}
body[data-mode="inline"] #viewport{width:100%;padding:12px;overflow:hidden}
body[data-mode="inline"] #stage{display:block;width:100%;text-align:center}
body[data-mode="fullscreen"] #viewport{position:fixed;inset:0;width:100vw;height:100vh;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none}
body[data-mode="fullscreen"] #stage{position:absolute;top:0;left:0;transform-origin:0 0}
</style></head><body data-mode="inline"><div id="viewport"><div id="stage"></div></div><script nonce="happy-mermaid">${safeMermaidJs}</script><script nonce="happy-mermaid">${safeClientScript}</script></body></html>`;

    const output = path.join(
        root,
        'sources/components/markdown/generated/mermaidRenderer.html'
    );
    fs.mkdirSync(path.dirname(output), { recursive: true });
    if (!fs.existsSync(output) || fs.readFileSync(output, 'utf8') !== html) {
        fs.writeFileSync(output, html);
    }
    return output;
};

if (require.main === module) module.exports();
