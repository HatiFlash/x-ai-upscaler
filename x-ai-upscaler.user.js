// ==UserScript==
// @name            X AI Upscaler
// @namespace       x-ai-upscaler
// @version         1.0.0
// @author          HatiFlash
// @description     Upscale photos on X (Twitter) with AI, right in the photo viewer. Runs on your own graphics card (Real-ESRGAN, WebGPU): HD toggle, before/after slider, magnifier, download.
// @description:fr  Améliore les photos de X (Twitter) par IA, directement dans la visionneuse. Calcul sur ta carte graphique (Real-ESRGAN, WebGPU) : bascule HD, comparateur avant/après, loupe, enregistrement.
// @license         MIT
// @homepageURL     https://github.com/HatiFlash/x-ai-upscaler
// @supportURL      https://github.com/HatiFlash/x-ai-upscaler/issues
// @icon            data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='16' fill='%230f1419'/%3E%3Ctext x='32' y='42' font-family='Arial,sans-serif' font-size='27' font-weight='700' fill='%23eff3f4' text-anchor='middle'%3EHD%3C/text%3E%3C/svg%3E
// @match           https://x.com/*
// @match           https://twitter.com/*
// @grant           GM_xmlhttpRequest
// @grant           GM_registerMenuCommand
// @grant           GM_getValue
// @grant           GM_setValue
// @connect         pbs.twimg.com
// @connect         github.com
// @connect         release-assets.githubusercontent.com
// @connect         objects.githubusercontent.com
// @run-at          document-idle
// @sandbox         DOM
// @noframes
// ==/UserScript==

/* global GM_xmlhttpRequest, GM_registerMenuCommand, GM_getValue, GM_setValue */

// AI models: Real-ESRGAN (c) 2021 Xintao Wang, BSD-3-Clause license
// https://github.com/xinntao/Real-ESRGAN
// They are downloaded once from the official releases, checked (SHA-256), then cached.
(() => {
    'use strict';

    const RELEASE = 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/';
    const MODELS = {
        soft: { file: 'realesr-general-wdn-x4v3.pth', sha: '1641f8c4464b9f097c9fdda5589273713f67cf59f3d909e0bd688f0cee269dca' },
        sharp: { file: 'realesr-general-x4v3.pth', sha: '8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292' }
    };
    const TILE = 224;
    const PAD = 16;             // overlap between tiles, avoids visible seams
    const FLIGHT = 3;             // tiles queued ahead on the GPU so it never sits idle
    const MAX_PIXELS = 4.3e6;     // larger sources are scaled down first
    const CACHE_PIXELS = 90e6;    // HD images kept in memory (4 bytes per pixel)
    const TICK = 120;             // how often the viewer is checked, in ms
    const IDLE = 2600;            // the bar fades out after this long without mouse movement
    const RETRIES = 2;            // automatic retries after an error

    // Interface in French for French browsers, in English for everyone else
    const french = /^fr\b/i.test(navigator.language);
    const tr = (en, fr) => (french ? fr : en);
    const log = (...a) => console.log('[X AI Upscaler]', ...a);

    // ───────────────────────── Settings ─────────────────────────

    const settings = {
        mode: GM_getValue('mode', 'soft') === 'sharp' ? 'sharp' : 'soft',   // default HD style
        auto: GM_getValue('auto', true) !== false,      // switch to HD as soon as a photo opens
        always: GM_getValue('always', false) === true,  // even if the photo is already sharp on screen
        zoom: Math.min(8, Math.max(1.5, +GM_getValue('zoom', 3) || 3))   // magnifier zoom
    };
    const save = (name, value) => { settings[name] = value; GM_setValue(name, value); };

    // ───────────────────────── Network ─────────────────────────

    class HttpError extends Error {
        constructor(code) { super(tr(`X did not send the photo (error ${code})`, `X n'a pas envoyé la photo (erreur ${code})`)); this.code = code; }
    }

    function request(url, type) {
        return new Promise((resolve, reject) => {
            GM_xmlhttpRequest({
                method: 'GET', url, responseType: type, timeout: 60000, anonymous: true,
                onload: r => (r.status === 200 ? resolve(r.response) : reject(new HttpError(r.status))),
                onerror: () => reject(new Error(tr('Connection failed', 'Connexion impossible'))),
                ontimeout: () => reject(new Error(tr('Timed out', 'Délai dépassé')))
            });
        });
    }

    // ───────────────────────── WebGPU engine ─────────────────────────

    // A .pth file is an uncompressed zip: data/0, data/1... (float32)
    function readPth(buf) {
        const v = new DataView(buf);
        let end = buf.byteLength - 22;
        while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
        const count = v.getUint16(end + 10, true);
        let p = v.getUint32(end + 16, true);
        const out = [];
        for (let i = 0; i < count; i++) {
            const size = v.getUint32(p + 20, true);
            const n = v.getUint16(p + 28, true);
            const local = v.getUint32(p + 42, true);
            const name = new TextDecoder().decode(new Uint8Array(buf, p + 46, n));
            const m = name.match(/\/data\/(\d+)$/);
            if (m) {
                const start = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
                out[+m[1]] = new Float32Array(buf.slice(start, start + size));
            }
            p += 46 + n + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
        }
        return out;
    }

    const engines = {};
    let gpu = null;
    let fatal = null;             // no WebGPU: retrying is pointless

    function loadEngine(name) {
        engines[name] ||= buildEngine(name).catch(e => { delete engines[name]; throw e; });
        return engines[name];
    }

    async function modelFile(url) {
        let store;
        try {
            store = await caches.open('x-ai-upscaler');
            const hit = await store.match(url);
            if (hit) return await hit.arrayBuffer();
        } catch { /* cache unavailable */ }
        const buf = await request(url, 'arraybuffer').catch(() => { throw new Error(tr('Could not download the HD model from GitHub', 'Modèle HD impossible à télécharger depuis GitHub')); });
        try { await store.put(url, new Response(buf.slice(0))); } catch { /* same */ }
        return buf;
    }

    // 3x3 convolution with Winograd's method, F(4x4, 3x3): going through an intermediate
    // 6x6 representation takes 4 times fewer multiplications for the same result.
    // The points 0, ±√2/2, ±√2 keep 16-bit rounding errors low.
    const WINO = (() => {
        const a = Math.SQRT2 / 2, b = Math.SQRT2, points = [0, a, -a, b, -b], n = 6;
        const lastOnly = size => Array.from({ length: size }, (_, k) => +(k === size - 1));
        const V = [...points.map(p => Array.from({ length: n }, (_, k) => p ** k)), lastOnly(n)];
        const A = V.map((row, i) => [...row, ...lastOnly(n).map((_, j) => +(i === j))]); // Gauss-Jordan inverse
        for (let c = 0; c < n; c++) {
            let best = c;
            for (let i = c; i < n; i++) if (Math.abs(A[i][c]) > Math.abs(A[best][c])) best = i;
            [A[c], A[best]] = [A[best], A[c]];
            const d = A[c][c];
            A[c] = A[c].map(v => v / d);
            for (let i = 0; i < n; i++) if (i !== c) { const k = A[i][c]; A[i] = A[i].map((v, j) => v - k * A[c][j]); }
        }
        const input = lastOnly(n).map((_, i) => A.map(row => row[n + i]));
        const weight = [...points.map(p => [1, p, p * p]), [0, 0, 1]];
        const output = [0, 1, 2, 3].map(k => [...points.map(p => p ** k), +(k === 3)]);
        for (let i = 0; i < n; i++) { // balances magnitudes between pixels and weights
            const k = Math.hypot(...input[i]);
            input[i] = input[i].map(v => v / k);
            weight[i] = weight[i].map(v => v * k);
        }
        return { input, weight, output };
    })();

    function getGpu() {
        gpu ||= (async () => {
            const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
            if (!adapter) {
                fatal = tr('WebGPU is not available. Turn on hardware acceleration in your browser, then reload the page.', 'WebGPU est indisponible. Active l\'accélération matérielle du navigateur, puis recharge la page.');
                throw new Error(fatal);
            }
            const f16 = adapter.features.has('shader-f16'); // 16-bit compute is much faster
            const device = await adapter.requestDevice({ requiredFeatures: f16 ? ['shader-f16'] : [] });
            device.lost.then(info => {
                log('graphics device was reset:', info.message || info.reason);
                gpu = null;
                for (const k of Object.keys(engines)) delete engines[k];
            });

            const T = f16 ? 'f16' : 'f32';
            const head = (f16 ? 'enable f16;\n' : '') + `
                struct Size { w: i32, h: i32 }
                @group(0) @binding(0) var<uniform> size: Size;
                fn bw() -> i32 { return (size.w + 3) / 4; }                         // 4x4 pixel blocks
                fn bh() -> i32 { return (size.h + 3) / 4; }
                fn blocks() -> i32 { return ((bw() * bh() + 63) / 64) * 64; }`;
            const make = code => device.createComputePipelineAsync({
                layout: 'auto',
                compute: { module: device.createShaderModule({ code: head + code }), entryPoint: 'main' }
            });
            const range = n => Array.from({ length: n }, (_, i) => i);
            const each = (n, fn) => range(n).map(fn).join('\n');
            const sum = (row, name) => row.map((c, i) => (Math.abs(c) < 1e-12 ? '' : `f32(${c.toFixed(9)}) * ${name(i)}`))
                .filter(Boolean).join(' + ');

            // 8-bit RGBA pixels -> network input
            const pack = make(`
                @group(0) @binding(1) var<storage, read> image: array<u32>;
                @group(0) @binding(2) var<storage, read_write> dst: array<vec4<${T}>>;
                @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                    if (i32(id.x) >= size.w * size.h) { return; }
                    dst[id.x] = vec4<${T}>(unpack4x8unorm(image[id.x]));
                }`);

            // First layer (only 3 channels): direct convolution, 16 channels per invocation
            const first = make(`
                @group(0) @binding(1) var<storage, read> src: array<vec4<${T}>>;
                @group(0) @binding(2) var<storage, read_write> dst: array<vec4<${T}>>;
                @group(0) @binding(3) var<storage, read> weights: array<mat4x4<${T}>>;
                @group(0) @binding(4) var<storage, read> extra: array<vec4<${T}>>;
                @compute @workgroup_size(8, 8, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                    let x = i32(id.x); let y = i32(id.y); let g = i32(id.z) * 4;
                    if (x >= size.w || y >= size.h) { return; }
                    ${each(4, k => `var a${k} = extra[g + ${k}];`)}
                    for (var t = 0; t < 9; t++) {
                        let px = x + t % 3 - 1; let py = y + t / 3 - 1;
                        if (px < 0 || py < 0 || px >= size.w || py >= size.h) { continue; }
                        let v = src[py * size.w + px];
                        ${each(4, k => `a${k} += weights[(g + ${k}) * 9 + t] * v;`)}
                    }
                    let o = (y * size.w + x) * 16 + g;
                    ${each(4, k => `dst[o + ${k}] = max(a${k}, vec4<${T}>(0.0)) + extra[16 + g + ${k}] * min(a${k}, vec4<${T}>(0.0));`)}
                }`);

            // Winograd 1/3: each 6x6 pixel block -> 36 components
            const enter = make(`
                @group(0) @binding(1) var<storage, read> src: array<vec4<${T}>>;
                @group(0) @binding(2) var<storage, read_write> X: array<vec4<${T}>>;
                fn at(x: i32, y: i32, g: i32) -> vec4<f32> {
                    if (x < 0 || y < 0 || x >= size.w || y >= size.h) { return vec4<f32>(0.0); }
                    return vec4<f32>(src[(y * size.w + x) * 16 + g]);
                }
                @compute @workgroup_size(16, 4, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                    let g = i32(id.x); let bx = i32(id.y); let by = i32(id.z);
                    if (bx >= bw() || by >= bh()) { return; }
                    let x0 = bx * 4 - 1; let y0 = by * 4 - 1;
                    ${each(6, y => each(6, x => `let d${y}${x} = at(x0 + ${x}, y0 + ${y}, g);`)
                        + '\n' + each(6, x => `let t${y}${x} = ${sum(WINO.input[x], j => `d${y}${j}`)};`))}
                    let o = (by * bw() + bx) * 16 + g; let step = blocks() * 16;
                    ${each(6, y => each(6, x => `X[${y * 6 + x} * step + o] = vec4<${T}>(${sum(WINO.input[y], j => `t${j}${x}`)});`))}
                }`);

            // Winograd 2/3: multiply by the weights. Each weight read is used for 8 blocks.
            const multiply = outG => make(`
                @group(0) @binding(1) var<storage, read> X: array<vec4<${T}>>;
                @group(0) @binding(2) var<storage, read> W: array<mat4x4<${T}>>;
                @group(0) @binding(3) var<storage, read_write> Y: array<vec4<${T}>>;
                var<workgroup> cache: array<vec4<${T}>, 1024>;
                @compute @workgroup_size(8, ${outG / 2}, 1) fn main(
                    @builtin(local_invocation_id) local: vec3<u32>,
                    @builtin(local_invocation_index) index: u32,
                    @builtin(workgroup_id) group: vec3<u32>) {
                    let f = i32(group.z); let b0 = i32(group.x) * 64; let n = blocks();
                    for (var i = i32(index); i < 1024; i += ${4 * outG}) { cache[i] = X[(f * n + b0) * 16 + i]; }
                    workgroupBarrier();
                    let og = i32(local.y) * 2; let b = i32(local.x) * 8;
                    let w = (f * ${outG} + og) * 16;
                    ${each(8, k => `var p${k} = vec4<${T}>(0.0); var q${k} = vec4<${T}>(0.0);`)}
                    for (var ig = 0; ig < 16; ig++) {
                        let m = W[w + ig]; let n = W[w + 16 + ig];
                        ${each(8, k => `let v${k} = cache[(b + ${k}) * 16 + ig]; p${k} += m * v${k}; q${k} += n * v${k};`)}
                    }
                    let o = (f * n + b0 + b) * ${outG} + og;
                    ${each(8, k => `Y[o + ${k * outG}] = p${k}; Y[o + ${k * outG + 1}] = q${k};`)}
                }`);

            // Winograd 3/3: 36 components -> 4x4 pixels, then bias and activation
            const leave = (outG, prelu) => make(`
                @group(0) @binding(1) var<storage, read> Y: array<vec4<${T}>>;
                @group(0) @binding(2) var<storage, read_write> dst: array<vec4<${T}>>;
                @group(0) @binding(3) var<storage, read> extra: array<vec4<${T}>>;
                @compute @workgroup_size(${outG}, 4, 1) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                    let g = i32(id.x); let bx = i32(id.y); let by = i32(id.z);
                    if (bx >= bw() || by >= bh()) { return; }
                    let i = (by * bw() + bx) * ${outG} + g; let step = blocks() * ${outG};
                    ${each(6, x => each(6, y => `let d${x}${y} = vec4<f32>(Y[${y * 6 + x} * step + i]);`)
                        + '\n' + each(4, y => `let t${y}${x} = ${sum(WINO.output[y], j => `d${x}${j}`)};`))}
                    let bias = vec4<f32>(extra[g]); let slope = vec4<f32>(extra[${outG} + g]); let zero = vec4<f32>(0.0);
                    ${each(4, y => `if (by * 4 + ${y} < size.h) {
                        ${each(4, x => `if (bx * 4 + ${x} < size.w) {
                            let v = bias + ${sum(WINO.output[x], j => `t${y}${j}`)};
                            dst[((by * 4 + ${y}) * size.w + bx * 4 + ${x}) * ${outG} + g] = vec4<${T}>(${prelu ? 'max(v, zero) + slope * min(v, zero)' : 'v + slope * zero'});
                        }`)}
                    }`)}
                }`);

            // x4 pixel shuffle + source image, averaged down to x2
            const join = make(`
                @group(0) @binding(1) var<storage, read> src: array<vec4<${T}>>;
                @group(0) @binding(2) var<storage, read_write> dst: array<u32>;
                @group(0) @binding(3) var<storage, read> image: array<u32>;
                @compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3<u32>) {
                    let X = i32(id.x); let Y = i32(id.y);
                    if (X >= size.w * 2 || Y >= size.h * 2) { return; }
                    let p = (Y / 2) * size.w + X / 2;
                    var rgb = vec3<f32>(0.0);
                    for (var j = 0; j < 2; j++) {
                        for (var i = 0; i < 2; i++) {
                            let sub = ((Y % 2) * 2 + j) * 4 + (X % 2) * 2 + i;
                            var v = vec3<f32>(0.0);
                            for (var c = 0; c < 3; c++) {
                                let k = c * 16 + sub;
                                v[c] = f32(src[p * 12 + k / 4][k % 4]);
                            }
                            rgb += clamp(v + unpack4x8unorm(image[p]).rgb, vec3<f32>(0.0), vec3<f32>(1.0));
                        }
                    }
                    dst[Y * size.w * 2 + X] = pack4x8unorm(vec4<f32>(rgb * 0.25, 1.0));
                }`);

            const names = ['pack', 'first', 'enter', 'multiply', 'multiplyLast', 'leave', 'leaveLast', 'join'];
            const built = await Promise.all(
                [pack, first, enter, multiply(16), multiply(12), leave(16, true), leave(12, false), join]);

            const side = TILE + 2 * PAD;
            const U = GPUBufferUsage;
            const buffer = (bytes, usage) => device.createBuffer({ size: bytes, usage });
            const value = f16 ? 8 : 16;                              // bytes for 4 channels
            const blocks = Math.ceil(Math.ceil(side / 4) ** 2 / 64) * 64;
            return {
                device, f16, pipes: Object.fromEntries(names.map((n, i) => [n, built[i]])),
                size: buffer(8, U.UNIFORM | U.COPY_DST),
                image: buffer(side * side * 4, U.STORAGE | U.COPY_DST),
                a: buffer(side * side * 16 * value, U.STORAGE),
                b: buffer(side * side * 16 * value, U.STORAGE),
                X: buffer(blocks * 36 * 16 * value, U.STORAGE),
                Y: buffer(blocks * 36 * 16 * value, U.STORAGE),
                out: buffer(side * side * 16, U.STORAGE | U.COPY_SRC),
                reads: Array.from({ length: FLIGHT }, () => buffer(side * side * 16, U.MAP_READ | U.COPY_DST))
            };
        })().catch(e => { gpu = null; throw e; });
        return gpu;
    }

    async function buildEngine(name) {
        const g = await getGpu();
        const { file, sha } = MODELS[name];
        const buf = await modelFile(RELEASE + file);
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buf)),
            b => b.toString(16).padStart(2, '0')).join('');
        if (digest !== sha) {
            try { await (await caches.open('x-ai-upscaler')).delete(RELEASE + file); } catch { /* nothing to do */ }
            throw new Error(tr('The HD model is corrupted or was modified', 'Modèle corrompu ou modifié'));
        }
        const data = readPth(buf);

        const upload = values => {
            let typed = values;
            if (g.f16) { // conversion float32 -> float16
                typed = new Uint16Array(values.length);
                const u = new Uint32Array(values.buffer, values.byteOffset, values.length);
                for (let i = 0; i < u.length; i++) {
                    const n = u[i], sign = (n >>> 16) & 0x8000, exp = ((n >>> 23) & 0xff) - 112;
                    typed[i] = exp <= 0 ? sign : sign | (((exp << 10) | ((n & 0x7fffff) >>> 13)) + ((n >>> 12) & 1));
                }
            }
            const b = g.device.createBuffer({
                size: typed.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
            });
            g.device.queue.writeBuffer(b, 0, typed);
            return b;
        };

        // 3x3 weights of a layer -> 36 matrices of 64 x outC
        const transform = (w, outC) => {
            const G = WINO.weight, W = new Float32Array(36 * outC * 64), t = new Float64Array(18);
            for (let oc = 0; oc < outC; oc++) {
                for (let ic = 0; ic < 64; ic++) {
                    const o = (oc * 64 + ic) * 9;
                    for (let r = 0; r < 6; r++) {
                        for (let c = 0; c < 3; c++) t[r * 3 + c] = G[r][0] * w[o + c] + G[r][1] * w[o + 3 + c] + G[r][2] * w[o + 6 + c];
                    }
                    const at = ((oc >> 2) * 16 + (ic >> 2)) * 16 + (ic & 3) * 4 + (oc & 3);
                    for (let r = 0; r < 6; r++) {
                        for (let c = 0; c < 6; c++) {
                            W[(r * 6 + c) * outC * 64 + at] = t[r * 3] * G[c][0] + t[r * 3 + 1] * G[c][1] + t[r * 3 + 2] * G[c][2];
                        }
                    }
                }
            }
            return W;
        };

        // Every pass needed for one tile, prepared once: [pipeline, bindings, dimensions]
        const passes = [];
        const add = (pipe, resources, groups) => passes.push([g.pipes[pipe], g.device.createBindGroup({
            layout: g.pipes[pipe].getBindGroupLayout(0),
            entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } }))
        }), groups]);
        const perBlock = (w, h) => [1, Math.ceil(w / 16), Math.ceil(h / 4)];

        add('pack', [g.size, g.image, g.a], (w, h) => [Math.ceil(w * h / 64), 1, 1]);
        let i = 0, src = g.a, dst = g.b;
        for (let n = 0; n < 34; n++) {
            const last = n === 33, outC = last ? 48 : 64;
            const w = data[i++], bias = data[i++];
            const extra = new Float32Array(outC * 2);
            extra.set(bias);
            if (!last) extra.set(data[i++], outC);
            if (n === 0) {
                const packed = new Float32Array(16 * 9 * 16);
                for (let oc = 0; oc < 64; oc++) {
                    for (let tap = 0; tap < 9; tap++) {
                        for (let ic = 0; ic < 3; ic++) packed[((oc >> 2) * 9 + tap) * 16 + ic * 4 + (oc & 3)] = w[(oc * 3 + ic) * 9 + tap];
                    }
                }
                add('first', [g.size, src, dst, upload(packed), upload(extra)], (w, h) => [Math.ceil(w / 8), Math.ceil(h / 8), 4]);
            } else {
                add('enter', [g.size, src, g.X], perBlock);
                add(last ? 'multiplyLast' : 'multiply', [g.size, g.X, upload(transform(w, outC)), g.Y],
                    (w, h) => [Math.ceil(Math.ceil(w / 4) * Math.ceil(h / 4) / 64), 1, 36]);
                add(last ? 'leaveLast' : 'leave', [g.size, g.Y, dst, upload(extra)], perBlock);
            }
            [src, dst] = [dst, src];
        }
        add('join', [g.size, src, g.out, g.image], (w, h) => [Math.ceil(w / 4), Math.ceil(h / 4), 1]);
        return { g, passes };
    }

    // Sends one tile to the GPU. Up to FLIGHT tiles can be queued,
    // each with its own read buffer; the page stays responsive meanwhile.
    async function runTile({ g, passes }, pixels, w, h) {
        const { device } = g;
        const read = g.reads.pop();
        device.queue.writeBuffer(g.size, 0, new Int32Array([w, h]));
        device.queue.writeBuffer(g.image, 0, pixels);
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        for (const [pipe, group, groups] of passes) {
            pass.setPipeline(pipe);
            pass.setBindGroup(0, group);
            pass.dispatchWorkgroups(...groups(w, h));
        }
        pass.end();
        const bytes = w * h * 16;
        encoder.copyBufferToBuffer(g.out, 0, read, 0, bytes);
        device.queue.submit([encoder.finish()]);
        try {
            await read.mapAsync(GPUMapMode.READ, 0, bytes);
            const result = new Uint8ClampedArray(read.getMappedRange(0, bytes).slice(0));
            read.unmap();
            return new ImageData(result, w * 2, h * 2);
        } finally {
            g.reads.push(read);
        }
    }

    // ───────────────────────── Photos ─────────────────────────

    // id -> { ext, src, w, h, alpha, loading, out: {soft, sharp}, error, tries, retryAt }
    // out[mode] = { canvas, tiles, total, ms, ready } : an interrupted job resumes where it stopped
    const photos = new Map();

    // Id of a photo on X, whatever size or format is displayed
    function parse(img) {
        try {
            const u = new URL(img.currentSrc || img.src);
            const m = u.hostname === 'pbs.twimg.com' && u.pathname.match(/^\/media\/([\w-]+)(?:\.(\w+))?/);
            return m ? { id: m[1], ext: u.searchParams.get('format') || m[2] || 'jpg' } : null;
        } catch {
            return null;
        }
    }

    function photo({ id, ext }) {
        let p = photos.get(id);
        if (p) photos.delete(id);           // moved to the end of the list: recently used
        else p = { id, ext, out: {}, tries: 0, retryAt: 0 };
        photos.set(id, p);
        return p;
    }

    function trim() {
        const keep = new Set([active?.id, ...(active?.near || []).map(n => n.id)]);
        const weight = p => Object.values(p.out).reduce((n, o) => n + o.canvas.width * o.canvas.height, 0)
            + (p.src ? p.src.canvas.width * p.src.canvas.height : 0);
        let total = 0;
        for (const p of photos.values()) total += weight(p);
        for (const [id, p] of photos) {
            if (total <= CACHE_PIXELS) break;
            if (keep.has(id)) continue;
            total -= weight(p);
            for (const o of Object.values(p.out)) o.canvas.width = 0; // frees the memory right away
            photos.delete(id);
        }
    }

    // "orig" only exists in the uploaded format, so several addresses are tried
    async function fetchOriginal(p) {
        const at = (format, name) => `https://pbs.twimg.com/media/${p.id}?format=${format}&name=${name}`;
        const urls = new Set([
            ...(p.ext === 'webp' ? [] : [at(p.ext, 'orig')]),
            at('jpg', 'orig'), at('png', 'orig'), at(p.ext, '4096x4096'), at(p.ext, 'large')
        ]);
        let last;
        for (const url of p.url ? [p.url] : urls) {
            try {
                const blob = await request(url, 'blob');
                p.url = url;
                return blob;
            } catch (e) {
                if (!(e instanceof HttpError) || e.code >= 500 || e.code === 429) throw e;
                last = e;
            }
        }
        throw last.code === 404 ? new Error(tr('Photo not found on X', 'Photo introuvable sur X')) : last;
    }

    function fail(p, e) {
        console.error('[X AI Upscaler]', p.id, e);
        if (++p.tries > RETRIES) p.error = e.message || String(e);
        else p.retryAt = performance.now() + 1200 * p.tries;
    }

    async function download(p) {
        p.loading = true;
        try {
            const blob = await fetchOriginal(p);
            let bitmap = await createImageBitmap(blob);
            p.w = bitmap.width; p.h = bitmap.height;
            const k = Math.sqrt(MAX_PIXELS / (p.w * p.h));
            if (k < 1) {
                bitmap.close();
                bitmap = await createImageBitmap(blob, {
                    resizeWidth: Math.round(p.w * k), resizeHeight: Math.round(p.h * k), resizeQuality: 'high'
                });
            }
            const canvas = document.createElement('canvas');
            canvas.width = bitmap.width; canvas.height = bitmap.height;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(bitmap, 0, 0);
            bitmap.close();
            if (blob.type !== 'image/jpeg') {
                const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
                for (let i = 3; i < d.length; i += 4) if (d[i] < 255) { p.alpha = true; break; }
            }
            p.src = ctx;
        } catch (e) {
            fail(p, e);
        } finally {
            p.loading = false;
            work();
        }
    }

    function start(p, m) {
        const { canvas: src } = p.src;
        const W = src.width, H = src.height;
        const canvas = document.createElement('canvas');
        canvas.width = W * 2; canvas.height = H * 2;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(src, 0, 0, W * 2, H * 2); // background, replaced tile by tile

        const tiles = [];
        for (let y = 0; y < H; y += TILE) {
            for (let x = 0; x < W; x += TILE) tiles.push([x, y]);
        }
        const dist = ([x, y]) => Math.hypot(x + TILE / 2 - W / 2, y + TILE / 2 - H / 2);
        tiles.sort((a, b) => dist(b) - dist(a)); // tiles are popped from the end: center first
        return (p.out[m] = { canvas, ctx, tiles, total: tiles.length, done: 0, ms: 0, ready: false });
    }

    async function upscale(p, m, engine) {
        const o = p.out[m] || start(p, m);
        const W = p.src.canvas.width, H = p.src.canvas.height;
        const wantedStill = () => { const next = nextTask(); return next?.p === p && next.m === m; };
        const flight = [];
        const began = performance.now();
        let shown = 0;
        try {
            for (;;) {
                while (flight.length < FLIGHT && o.tiles.length && wantedStill()) {
                    const at = o.tiles.pop(), [x, y] = at;
                    const x0 = Math.max(0, x - PAD), y0 = Math.max(0, y - PAD);
                    const x1 = Math.min(W, x + TILE + PAD), y1 = Math.min(H, y + TILE + PAD);
                    const input = p.src.getImageData(x0, y0, x1 - x0, y1 - y0);
                    const result = runTile(engine, input.data, x1 - x0, y1 - y0);
                    result.catch(() => {}); // the error is handled below, in order
                    flight.push({ at, x0, y0, result });
                }
                if (!flight.length) break;
                const { at: [x, y], x0, y0, result } = flight[0];
                o.ctx.putImageData(await result, x0 * 2, y0 * 2, (x - x0) * 2, (y - y0) * 2,
                    Math.min(TILE, W - x) * 2, Math.min(TILE, H - y) * 2);
                flight.shift();
                o.done++;
                if (active?.id === p.id && performance.now() - shown > 30) { shown = performance.now(); render(); }
            }
        } catch (e) {
            await Promise.allSettled(flight.map(f => f.result));
            o.tiles.push(...flight.reverse().map(f => f.at)); // to be redone
            throw e;
        } finally {
            o.ms += performance.now() - began;
        }
        if (o.tiles.length) return; // something more urgent came up: will resume here
        if (p.alpha) { // the network ignores transparency: put it back
            o.ctx.globalCompositeOperation = 'destination-in';
            o.ctx.drawImage(p.src.canvas, 0, 0, W * 2, H * 2);
        }
        o.ready = true;
        p.tries = 0;
        log(m, `${W}x${H} -> ${W * 2}x${H * 2}`, Math.round(o.ms) + ' ms');
        trim();
    }

    // ───────────────────────── Queue ─────────────────────────

    let active = null;    // open photo: { id, ext, img, dialog, box, near, choice }
    let working = false;

    // Does the photo already have more pixels than the space it fills?
    const sharp = (p, box) =>
        !!p?.w && Math.min(box.w / p.w, box.h / p.h) * devicePixelRatio <= 1.02;

    // What to show: the user's choice, otherwise HD when it brings something
    function view() {
        if (active.choice) return active.choice === 'orig' ? 'orig' : settings.mode;
        if (!settings.auto) return 'orig';
        const p = photos.get(active.id);
        if (p?.out[settings.mode]?.ready || settings.always) return settings.mode;
        return sharp(p, active.box) ? 'orig' : settings.mode;
    }

    // By priority: open photo, then its carousel neighbors. The script does nothing in the timeline.
    function wanted() {
        if (fatal || !active) return [];
        const { mode, auto, always } = settings;
        const list = [];
        if (auto || active.choice === 'hd') list.push({ ref: active, m: mode, force: always || active.choice === 'hd' });
        if (auto) for (const ref of active.near) list.push({ ref, m: mode, force: always });
        return list;
    }

    function nextTask() {
        const now = performance.now();
        const moving = active && now - active.since < 400; // the carousel is sliding: no work ahead of time
        for (const { ref, m, force } of wanted()) {
            if (moving && ref !== active) continue;
            const p = photos.get(ref.id);
            if (!p?.src || p.error || p.retryAt > now || p.out[m]?.ready) continue;
            if (!force && sharp(p, active.box)) continue;
            return { p, m };
        }
        return null;
    }

    async function work() {
        // Downloads run in parallel: a slow photo does not block the others
        const now = performance.now();
        for (const { ref } of wanted()) {
            const p = photos.get(ref.id) || photo(ref);
            if (!p.src && !p.loading && !p.error && p.retryAt <= now) download(p);
        }
        if (working) return;
        working = true;
        try {
            for (let task; (task = nextTask());) {
                // Always yields to the browser, so the page cannot freeze
                await new Promise(resolve => setTimeout(resolve, 0));
                try {
                    await upscale(task.p, task.m, await loadEngine(task.m));
                } catch (e) {
                    fail(task.p, e);
                }
            }
        } finally {
            working = false;
            render();
        }
    }

    // ───────────────────────── X photo viewer ─────────────────────────

    const inViewer = () => /\/status\/\d+\/(photo\/\d+|mediaviewer)/i.test(location.pathname);

    // X keeps neighboring photos in the page: the right one is given by its rank in the URL.
    // Otherwise (single-photo post), it is the one aligned with the left edge.
    function look() {
        if (!inViewer()) return null;
        const slides = Array.from(document.querySelectorAll('[aria-modal="true"] [data-testid="swipe-to-dismiss"]'));
        const dialog = slides[0]?.closest('[aria-modal="true"]') || document.querySelector('[aria-modal="true"]');
        if (!dialog) return null;
        const photoIn = el => Array.from(el.querySelectorAll('img')).find(parse);

        if (!slides.length) { // X changed its page: fall back to the largest visible photo
            const area = i => { const r = i.getBoundingClientRect(); return r.width * r.height; };
            const img = Array.from(dialog.querySelectorAll('img')).filter(parse).sort((a, b) => area(b) - area(a))[0];
            const r = img?.getBoundingClientRect();
            if (!r || r.width < 200) return null;
            return { ...parse(img), img, dialog, near: [], box: { w: r.width, h: r.height }, middle: r.left + r.width / 2 };
        }

        const left = dialog.getBoundingClientRect().left;
        const rects = slides.map(s => s.getBoundingClientRect());
        let n = 0;
        rects.forEach((r, i) => { if (Math.abs(r.left - left) < Math.abs(rects[n].left - left)) n = i; });
        const rank = location.pathname.match(/\/photo\/(\d+)/)?.[1];
        const item = rank && slides[0].closest('li')?.parentElement.children[rank - 1];
        if (item) n = slides.findIndex(s => item.contains(s));
        const img = slides[n] && photoIn(slides[n]);
        if (!img) return null; // a video, or a photo that has not loaded yet
        const r = img.parentElement.getBoundingClientRect();
        const near = [slides[n + 1], slides[n - 1]].map(s => s && photoIn(s)).filter(Boolean).map(parse);
        return { ...parse(img), img, dialog, near, box: { w: r.width, h: r.height }, middle: rects[n].width / 2 };
    }

    function tick() {
        const seen = look();
        if (!seen) {
            if (active || bar) close();
            return;
        }
        if (active?.id === seen.id) Object.assign(active, seen);
        else {
            layer?.host.remove();
            frameCursor(false);
            active = { choice: null, since: performance.now(), ...seen };
            photo(seen);
            wake();
        }
        render();
        work();
    }

    function close() {
        frameCursor(false);
        layer?.host.remove();
        bar?.host.remove();
        lens?.host.remove();
        active = bar = layer = lens = null;
        compare = menu = loupe = false;
        split = 50;
    }

    // ───────────────────────── Interface ─────────────────────────

    let bar = null, layer = null, lens = null;
    let compare = false, menu = false, loupe = false, split = 50;
    const mouse = { x: -1e4, y: -1e4 };
    let lastMove = 0, saved = 0, saving = false;

    const LABELS = { soft: tr('Soft HD', 'HD doux'), sharp: tr('Sharp HD', 'HD net') };
    const LENS = 260;     // magnifier diameter, in pixels
    const icon = d => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
    const MENU_ICON = icon('<path d="M4 8h9"/><path d="M19 8h1"/><circle cx="16" cy="8" r="2.3"/><path d="M4 16h1"/><path d="M11 16h9"/><circle cx="8" cy="16" r="2.3"/>');

    const FONT = 'TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

    const BAR_HTML = `
        <style>
            :host { all: initial; position: absolute; top: 14px; z-index: 5; transform: translateX(-50%);
                font: 500 12px/1 ${FONT}; color: #eff3f4; transition: opacity .2s; }
            :host([data-idle]) { opacity: 0; pointer-events: none; transition-duration: .5s; }
            * { box-sizing: border-box; }
            button { all: unset; box-sizing: border-box; cursor: pointer; }
            button:focus-visible, input:focus-visible + i { outline: 2px solid #1d9bf0; outline-offset: 1px; }
            [hidden] { display: none !important; }
            .bar, .note, .menu { background: rgba(15, 20, 25, .72); backdrop-filter: blur(14px) saturate(1.3); margin: 0 auto; }
            .bar { display: flex; align-items: center; height: 30px; padding: 2px; border-radius: 15px; width: max-content; }
            .seg { display: flex; }
            .seg button { position: relative; height: 26px; padding: 0 11px; border-radius: 13px; line-height: 26px;
                white-space: nowrap; text-align: center; color: #c4cbd0; }
            .seg button:hover { color: #fff; }
            /* The active button is also the progress bar: it fills up while computing */
            .seg button[aria-pressed="true"] { background: rgba(239, 243, 244, .2); color: #fff; }
            .seg button[aria-pressed="true"]::after { content: attr(data-label); position: absolute; inset: 0;
                border-radius: 13px; background: #eff3f4; color: #0f1419;
                clip-path: inset(0 calc(100% - var(--done, 100%)) 0 0); transition: clip-path .12s linear; }
            .flip { width: 70px; padding: 0 !important; }
            .more { width: 26px; height: 26px; margin-left: 2px; border-radius: 50%; display: grid; place-items: center; }
            .more:hover, .more[aria-expanded="true"] { background: rgba(239, 243, 244, .18); }
            .note { width: max-content; max-width: min(300px, 80vw); margin-top: 6px; padding: 6px 10px; border-radius: 12px;
                line-height: 1.35; text-align: center; }
            .note button { margin-left: 8px; color: #6bc0ff; font-weight: 700; }
            .menu { width: 228px; margin-top: 6px; padding: 5px; border-radius: 14px; background: rgba(15, 20, 25, .92); }
            .row { display: flex; align-items: center; width: 100%; height: 32px; padding: 0 9px; border-radius: 9px; font-size: 13px; }
            button.row:hover:not([disabled]), label.row:hover { background: rgba(239, 243, 244, .1); }
            .row > :first-child { flex: 1; }
            .row[disabled] { opacity: .4; cursor: default; }
            .row[aria-pressed="true"] { color: #6bc0ff; }
            label.row { cursor: pointer; }
            kbd { font: inherit; font-size: 12px; color: #9aa4ab; }
            hr { height: 1px; margin: 5px 9px; border: 0; background: rgba(239, 243, 244, .14); }
            .row .seg { flex: none; margin-right: -5px; }
            .menu input { position: absolute; opacity: 0; pointer-events: none; }
            .menu i { position: relative; flex: none; width: 30px; height: 18px; border-radius: 9px; background: #536471; transition: background .15s; }
            .menu i::after { content: ''; position: absolute; left: 2px; top: 2px; width: 14px; height: 14px; border-radius: 50%;
                background: #fff; transition: transform .15s; }
            .menu input:checked + i { background: #1d9bf0; }
            .menu input:checked + i::after { transform: translateX(12px); }
            .info { margin: 4px 9px 6px; font-weight: 400; line-height: 1.4; color: #9aa4ab; }
            @media (prefers-reduced-motion: reduce) { * , :host { transition: none !important; } }
        </style>
        <div class="bar">
            <div class="seg" title="${tr('Switch between original and HD (V)', 'Basculer entre original et HD (V)')}">
                <button class="flip" data-label="HD">Original</button>
            </div>
            <button class="more" title="${tr('Tools and settings', 'Outils et réglages')}" aria-label="${tr('Tools and settings', 'Outils et réglages')}">${MENU_ICON}</button>
        </div>
        <div class="note" role="status" hidden><span></span><button hidden>${tr('Retry', 'Réessayer')}</button></div>
        <div class="menu" hidden>
            <button class="row" data-act="compare"><span>${tr('Compare', 'Comparer')}</span><kbd>C</kbd></button>
            <button class="row" data-act="loupe"><span>${tr('Magnifier', 'Loupe')}</span><kbd>Z</kbd></button>
            <button class="row" data-act="force"><span>${tr('Force HD', 'Forcer la HD')}</span><kbd>H</kbd></button>
            <button class="row" data-act="save"><span>${tr('Save', 'Enregistrer')}</span></button>
            <hr>
            <div class="row"><span>${tr('Default style', 'Rendu par défaut')}</span><div class="seg" role="group" aria-label="${tr('Default HD style', 'Rendu HD par défaut')}">
                <button data-mode="soft" data-label="${tr('Soft', 'Doux')}" title="${tr('Smooths noise and compression artifacts', 'Bruit et artefacts lissés')}">${tr('Soft', 'Doux')}</button>
                <button data-mode="sharp" data-label="${tr('Sharp', 'Net')}" title="${tr('Keeps textures and grain', 'Textures et grain conservés')}">${tr('Sharp', 'Net')}</button></div></div>
            <label class="row"><span>${tr('HD on open', 'HD dès l\'ouverture')}</span><input type="checkbox" data-set="auto"><i></i></label>
            <label class="row"><span>${tr('Always force HD', 'Toujours forcer la HD')}</span><input type="checkbox" data-set="always"><i></i></label>
            <div class="info"></div>
        </div>`;

    const LENS_HTML = `
        <style>
            :host { all: initial; position: absolute; left: 0; top: 0; z-index: 4; pointer-events: none; will-change: transform; }
            canvas { display: block; width: ${LENS}px; height: ${LENS}px; border-radius: 50%; background: #000;
                box-shadow: 0 0 0 2px rgba(255, 255, 255, .9), 0 6px 24px rgba(0, 0, 0, .5); }
        </style><canvas></canvas>`;

    const LAYER_HTML = `
        <style>
            :host { all: initial; position: absolute; inset: 0; z-index: 1; pointer-events: none; font: 700 12px/1 ${FONT}; color: #fff; }
            :host([data-compare]) { pointer-events: auto; cursor: ew-resize; touch-action: none; user-select: none; }
            canvas { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
            :host([data-compare]) canvas { clip-path: inset(0 0 0 var(--x)); }
            .line, .tag { display: none; }
            :host([data-compare]) .line, :host([data-compare]) .tag { display: block; }
            .line { position: absolute; top: 0; bottom: 0; left: var(--x); width: 2px; margin-left: -1px; background: #fff;
                box-shadow: 0 0 6px rgba(0, 0, 0, .5); }
            .knob { position: absolute; top: 50%; left: 50%; width: 36px; height: 36px; margin: -18px; border-radius: 50%;
                display: grid; place-items: center; background: #fff; color: #0f1419; box-shadow: 0 1px 8px rgba(0, 0, 0, .45); }
            .knob:focus-visible { outline: 3px solid #1d9bf0; }
            .tag { position: absolute; bottom: 12px; padding: 7px 10px; border-radius: 14px; background: rgba(15, 20, 25, .75); transition: opacity .15s; }
            .before { left: 12px; } .after { right: 12px; }
        </style>
        <div class="line"><div class="knob" tabindex="0" role="slider" aria-label="${tr('Comparison position', 'Position de la comparaison')}" aria-valuemin="0" aria-valuemax="100">
            ${icon('<path d="m9 7-5 5 5 5"/><path d="m15 7 5 5-5 5"/>')}</div></div>
        <div class="tag before">Original</div><div class="tag after"></div>`;

    function shadow(html) {
        const host = document.createElement('div');
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = html;
        return { host, root, $: s => root.querySelector(s), $$: s => Array.from(root.querySelectorAll(s)) };
    }

    // X must not react to our clicks (closing, swiping to the next photo)
    const isolate = host => ['click', 'dblclick', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'touchstart', 'touchmove', 'touchend']
        .forEach(t => host.addEventListener(t, e => e.stopPropagation()));

    function choose(v) {
        if (!active) return;
        active.choice = v;                  // "hd" also applies to an already sharp photo: it is an explicit choice
        if (v === 'orig') compare = false;
        render();
        work();
    }

    const toggleView = () => choose(view() === 'orig' ? 'hd' : 'orig');

    function toggleCompare() {
        if (!active || fatal) return;
        compare = !compare;
        if (compare) { split = 50; loupe = false; if (view() === 'orig') active.choice = 'hd'; }
        render();
        work();
    }

    function toggleLoupe() {
        if (!active) return;
        loupe = !loupe;
        if (loupe) compare = false;
        render();
    }

    // The pointer would get in the way under the magnifier: hidden over the photo only
    function frameCursor(hide) {
        const frame = active?.img.parentElement;
        if (frame && frame.style.cursor !== (hide ? 'none' : '')) frame.style.cursor = hide ? 'none' : '';
    }

    const overPhoto = () => {
        const r = active?.img.getBoundingClientRect();
        return r && mouse.x >= r.left && mouse.x <= r.right && mouse.y >= r.top && mouse.y <= r.bottom ? r : null;
    };

    // Magnifies the displayed version (HD or original) around the pointer
    function drawLens() {
        const r = loupe && !menu && !bar?.over ? overPhoto() : null;
        frameCursor(!!r);
        if (!r) { if (lens?.host.isConnected) lens.host.remove(); return; }
        lens ||= shadow(LENS_HTML);
        if (lens.host.parentElement !== active.dialog) active.dialog.append(lens.host);
        const p = photos.get(active.id), v = view();
        const source = (v !== 'orig' && p?.out[v]?.canvas) || p?.src?.canvas || active.img;
        const sw = source.naturalWidth || source.width, sh = source.naturalHeight || source.height;
        if (!sw) return;
        const canvas = lens.$('canvas'), side = Math.round(LENS * devicePixelRatio);
        if (canvas.width !== side) canvas.width = canvas.height = side;
        const ctx = canvas.getContext('2d');
        const k = settings.zoom * devicePixelRatio;
        ctx.clearRect(0, 0, side, side);
        ctx.imageSmoothingQuality = 'high';
        // The whole photo, scaled k times and shifted: only the disc gets drawn
        ctx.drawImage(source, 0, 0, sw, sh,
            side / 2 - (mouse.x - r.left) * k, side / 2 - (mouse.y - r.top) * k, r.width * k, r.height * k);
        const d = active.dialog.getBoundingClientRect();
        lens.host.style.transform = `translate(${mouse.x - d.left - LENS / 2}px, ${mouse.y - d.top - LENS / 2}px)`;
    }

    function retry() {
        const p = photos.get(active?.id);
        if (!p) return;
        p.error = null; p.tries = 0; p.retryAt = 0;
        render();
        work();
    }

    async function saveFile() {
        const v = view(), p = photos.get(active.id), o = p?.out[v];
        if (saving || (v !== 'orig' && !o?.ready)) return;
        saving = true;
        render();
        try {
            const blob = v === 'orig'
                ? await fetchOriginal(p)
                : await new Promise((ok, ko) => o.canvas.toBlob(b => (b ? ok(b) : ko(new Error(tr('Image too large', 'Image trop grande')))),
                    p.alpha ? 'image/png' : 'image/jpeg', 0.95));
            const [, user = 'x', status = p.id, n = '1'] = location.pathname.match(/^\/([^/]+)\/status\/(\d+)(?:\/photo\/(\d+))?/) || [];
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = [user, status, n].concat(v === 'orig' ? [] : 'HD-' + v.toLowerCase()).join('_')
                + (blob.type === 'image/png' ? '.png' : blob.type === 'image/webp' ? '.webp' : '.jpg');
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 30000);
            saved = performance.now();
            setTimeout(render, 1600);
        } catch (e) {
            console.error('[X AI Upscaler] save', e);
            if (active) active.saveError = tr('Could not save: ', 'Enregistrement impossible : ') + e.message;
            setTimeout(() => { if (active) active.saveError = null; render(); }, 5000);
        } finally {
            saving = false;
            render();
        }
    }

    function makeBar() {
        const ui = shadow(BAR_HTML);
        isolate(ui.host);
        // Mouse clicks do not take focus, so X's arrow keys keep changing photos
        ui.root.addEventListener('mousedown', e => e.preventDefault());
        ui.$('.flip').onclick = toggleView;
        for (const b of ui.$$('[data-mode]')) b.onclick = () => { save('mode', b.dataset.mode); render(); work(); };
        const acts = { compare: toggleCompare, loupe: toggleLoupe, force: () => choose('hd'), save: saveFile };
        for (const b of ui.$$('[data-act]')) {
            b.onclick = () => { if (b.dataset.act !== 'save') menu = false; acts[b.dataset.act](); };
        }
        ui.$('.more').onclick = () => { menu = !menu; render(); };
        ui.$('.note button').onclick = retry;
        for (const c of ui.$$('[data-set]')) {
            c.onchange = () => { save(c.dataset.set, c.checked); render(); work(); };
        }
        ui.host.addEventListener('pointerenter', () => { ui.over = true; });
        ui.host.addEventListener('pointerleave', () => { ui.over = false; wake(); });
        return ui;
    }

    function makeLayer() {
        const ui = shadow(LAYER_HTML);
        isolate(ui.host);
        const move = e => {
            const r = ui.host.getBoundingClientRect();
            split = Math.min(100, Math.max(0, (e.clientX - r.left) / r.width * 100));
            render();
        };
        ui.host.addEventListener('pointerdown', e => {
            if (!compare || e.button) return;
            e.preventDefault();
            ui.host.setPointerCapture(e.pointerId);
            ui.drag = true;
            move(e);
        });
        ui.host.addEventListener('pointermove', e => { if (ui.drag) move(e); });
        for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) ui.host.addEventListener(t, () => { ui.drag = false; });
        return ui;
    }

    // Only touches the page when something changed
    const put = (el, name, value) => { if (el[name] !== value) el[name] = value; };
    const attr = (el, name, value) => {
        if (value === null) { if (el.hasAttribute(name)) el.removeAttribute(name); }
        else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
    };
    const css = (el, name, value) => { if (el.style.getPropertyValue(name) !== value) el.style.setProperty(name, value); };

    function render() {
        if (!active) return;
        const p = photos.get(active.id);
        const v = view();
        const o = v === 'orig' ? null : p?.out[v];

        // HD layer, inside the photo's own frame
        if (o) {
            layer ||= makeLayer();
            const { host } = layer;
            if (layer.canvas !== o.canvas) {
                layer.canvas?.remove();
                layer.canvas = o.canvas;
                layer.root.append(o.canvas);
                layer.root.append(layer.$('.line'), layer.$('.before'), layer.$('.after')); // always on top
            }
            const frame = active.img.parentElement;
            if (host.parentElement !== frame) {
                if (getComputedStyle(frame).position === 'static') frame.style.position = 'relative';
                frame.append(host);
            }
            attr(host, 'data-compare', compare ? '' : null);
            css(host, '--x', split.toFixed(2) + '%');
            put(layer.$('.after'), 'textContent', LABELS[v]);
            css(layer.$('.before'), 'opacity', split < 14 ? '0' : '1');
            css(layer.$('.after'), 'opacity', split > 86 ? '0' : '1');
            attr(layer.$('.knob'), 'aria-valuenow', String(Math.round(split)));
        } else if (layer?.host.isConnected) layer.host.remove();

        // Bar
        bar ||= makeBar();
        if (bar.host.parentElement !== active.dialog) active.dialog.append(bar.host);
        css(bar.host, 'left', Math.round(active.middle) + 'px');
        const part = !o ? 0 : o.ready ? 100 : Math.round(o.done / o.total * 100);
        const flip = bar.$('.flip');
        attr(flip, 'aria-pressed', String(v !== 'orig'));
        css(flip, '--done', part + '%');
        put(flip, 'textContent', v === 'orig' ? 'Original' : 'HD');

        // Message: only when there is something to say
        let text = '';
        if (fatal) text = fatal;
        else if (active.saveError) text = active.saveError;
        else if (p?.error) text = p.error;
        else if (p?.retryAt > performance.now()) text = tr('Retrying…', 'Nouvelle tentative…');
        else if (v !== 'orig' && !o && !p?.src) text = tr('Downloading photo…', 'Téléchargement de la photo…');
        else if (v !== 'orig' && !o) text = tr('Preparing the model…', 'Préparation du modèle…');
        else if (v === 'orig' && !active.choice && settings.auto) text = tr('Already sharp. Press H to force HD', 'Déjà nette. H pour forcer la HD');
        const note = bar.$('.note');
        put(note, 'hidden', !text || menu);
        put(note.firstElementChild, 'textContent', text);
        put(note.lastElementChild, 'hidden', !p?.error || !!fatal);

        attr(bar.$('.more'), 'aria-expanded', String(menu));
        put(bar.$('.menu'), 'hidden', !menu);
        if (menu) {
            for (const c of bar.$$('[data-set]')) put(c, 'checked', settings[c.dataset.set]);
            for (const b of bar.$$('[data-mode]')) attr(b, 'aria-pressed', String(b.dataset.mode === settings.mode));
            attr(bar.$('[data-act="compare"]'), 'aria-pressed', String(compare));
            attr(bar.$('[data-act="loupe"]'), 'aria-pressed', String(loupe));
            put(bar.$('[data-act="force"]'), 'disabled', v !== 'orig');
            const saveBtn = bar.$('[data-act="save"]');
            put(saveBtn, 'disabled', saving || (v !== 'orig' && !o?.ready));
            const just = saved && performance.now() - saved < 1500;
            put(saveBtn.firstElementChild, 'textContent',
                just ? tr('Saved', 'Enregistré') : v === 'orig' ? tr('Save original', 'Enregistrer l\'original') : tr('Save HD', 'Enregistrer la HD'));
            const shown = o?.ready ? o.canvas : null;
            put(bar.$('.info'), 'textContent', !p?.w ? '' : `${p.w} × ${p.h}` + (shown
                ? ` → ${shown.width} × ${shown.height}, ${(o.ms / 1000).toLocaleString(french ? 'fr' : 'en', { maximumFractionDigits: 1 })} s` : ''));
        }
        drawLens();

        const busy = menu || bar.over || !!fatal || !!p?.error || (v !== 'orig' && !o?.ready) || bar.root.querySelector(':focus-visible');
        attr(bar.host, 'data-idle', !busy && performance.now() - lastMove > IDLE ? '' : null);
    }

    function wake() {
        lastMove = performance.now();
        if (active && bar?.host.hasAttribute('data-idle')) render();
    }

    // ───────────────────────── Events ─────────────────────────

    document.addEventListener('pointermove', e => {
        if (!active) return;
        mouse.x = e.clientX; mouse.y = e.clientY;
        if (loupe) drawLens(); else wake();   // the bar stays hidden while inspecting
    }, { capture: true, passive: true });
    window.addEventListener('wheel', e => {   // the wheel adjusts the zoom
        if (!loupe || !active || e.ctrlKey || !overPhoto()) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        save('zoom', Math.min(8, Math.max(1.5, +(settings.zoom * (e.deltaY < 0 ? 1.15 : 1 / 1.15)).toFixed(2))));
        drawLens();
    }, { capture: true, passive: false });
    document.addEventListener('pointerdown', e => {
        wake();
        if (menu && bar && !e.composedPath().includes(bar.host)) { menu = false; render(); }
    }, true);

    // When a timeline photo is clicked, prepare the engine and the photo while X opens the viewer
    document.addEventListener('pointerdown', e => {
        if (!settings.auto || active || fatal || e.button) return;
        const img = e.target.closest?.('a[href*="/photo/"]')?.querySelector('img');
        const ref = img && parse(img);
        if (!ref) return;
        loadEngine(settings.mode).catch(() => {}); // any error will be reported once the viewer is open
        const p = photo(ref);
        if (!p.src && !p.loading && !p.error) download(p);
    }, true);

    let lastG = -1e9;
    window.addEventListener('keydown', e => {
        if (!active || e.ctrlKey || e.metaKey || e.altKey) return;
        const target = e.composedPath()[0];
        if (target?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName) && target.type !== 'checkbox') return;
        const eat = () => { e.preventDefault(); e.stopImmediatePropagation(); };
        if (e.key === 'Escape' && (menu || compare || loupe)) {
            eat();
            if (menu) menu = false; else compare = loupe = false;
            return render();
        }
        if (/^Arrow(Left|Right)$/.test(e.key) && target?.classList?.contains('knob')) {
            eat();
            split = Math.min(100, Math.max(0, split + (e.key === 'ArrowLeft' ? -4 : 4)));
            return render();
        }
        const key = e.key.toLowerCase();
        if (key === 'g') { lastG = performance.now(); return; }       // "g" then a letter is an X shortcut
        if (e.repeat || performance.now() - lastG < 1200) return;
        if (key === 'v') { eat(); wake(); toggleView(); }
        else if (key === 'c') { eat(); wake(); toggleCompare(); }
        else if (key === 'z') { eat(); toggleLoupe(); }
        else if (key === 'h') { eat(); wake(); choose('hd'); }
    }, true);

    GM_registerMenuCommand(tr('Diagnostics', 'Diagnostic'), async () => {
        const p = photos.get(active?.id);
        const card = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
        const yes = tr('yes', 'oui'), no = tr('no', 'non');
        alert([
            tr('Photo detected: ', 'Photo détectée : ') + (active ? active.id : no),
            'WebGPU' + tr(': ', ' : ') + (card ? yes + ' (' + [card.info?.vendor, card.info?.architecture].filter(Boolean).join(' ') + ')' : no),
            tr('16-bit compute: ', 'Calcul 16 bits : ') + (card?.features.has('shader-f16') ? yes : no),
            tr('Error: ', 'Erreur : ') + (fatal || p?.error || tr('none', 'aucune'))
        ].join('\n'));
    });

    // Models only load with the first photo opened: nothing runs in the timeline
    setInterval(tick, TICK);
    tick();
})();
