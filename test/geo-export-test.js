/**
 * GEO export test: every Curve Loop must be a closed chain of existing, non-degenerate curves.
 * Covers the edges of the valid parameter range (nail 0°/180°, regions rounded past 180°, zero layers).
 *
 * Run with: npm test
 */
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { generate } from '../js/parafin-api.esm.js';

const jsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'js');
const code = ['project-io.js', 'exporter.js']
    .map(f => fs.readFileSync(path.join(jsDir, f), 'utf8').replace(/^\uFEFF/, '')).join('\n;\n');
const Exporter = vm.runInNewContext(code + '\n;Exporter;', {});

const cases = {
    'defaults': {},
    'no nail': { nailAngularExtent: 0 },
    '180° nail': { nailAngularExtent: 180 },
    'no nail, no stratum corneum': { nailAngularExtent: 0, stratumCorneumThickness: 0 },
    '180° nail, no stratum corneum': { nailAngularExtent: 180, stratumCorneumThickness: 0 },
    'ridges past 180°': { fingerprintAngularExtent: 180 },
    'papillae past 180°': { epidermisDermisAngularExtent: 180 },
    'both past 180°, no nail': { fingerprintAngularExtent: 180, epidermisDermisAngularExtent: 180, nailAngularExtent: 0 },
    'smooth, 180° extents': { fingerprintAngularExtent: 180, epidermisDermisAngularExtent: 180, fingerprintRidgeHeight: 0, epidermisDermisHeight: 0 },
    'smooth, 180° extents and nail': { fingerprintAngularExtent: 180, epidermisDermisAngularExtent: 180, nailAngularExtent: 180, fingerprintRidgeHeight: 0, epidermisDermisHeight: 0 },
    'no dermis': { dermisThickness: 0, epidermisDermisHeight: 0 },
    'very thin stratum corneum': { stratumCorneumThickness: 1e-6 }
};

const problems = [];
for (const [name, overrides] of Object.entries(cases)) {
    const result = generate(overrides);
    const geo = Exporter.generateGEO(result.parameters, result);
    const fail = (msg) => problems.push(name + ': ' + msg);
    if (/\b(NaN|undefined|null|Infinity)\b/.test(geo)) fail('invalid token in GEO');

    const points = new Map(), curves = new Map();
    for (const m of geo.matchAll(/^Point\((\d+)\)\s*= \{([^,]+),\s*([^,]+),/gm)) points.set(+m[1], [+m[2], +m[3]]);
    for (const m of geo.matchAll(/^(Ellipse|BSpline|Spline|Line)\((\d+)\)\s*= \{([^}]+)\}/gm)) {
        const ids = m[3].split(',').map(Number);
        const a = ids[0], b = ids[ids.length - 1];
        curves.set(+m[2], [a, b]);
        const [p, q] = [points.get(a), points.get(b)];
        if (!p || !q || Math.hypot(p[0] - q[0], p[1] - q[1]) < 1e-6) fail('zero-length curve ' + m[2]);
        if ((m[1] === 'BSpline' || m[1] === 'Spline') && ids.length < 10) fail('spline curve without interior points');
    }
    for (const m of geo.matchAll(/^Curve Loop\((\d+)\) = \{([\s\S]*?)\};/gm)) {
        const ends = m[2].replace(/\/\/.*$/gm, '').split(',').map(Number).map(id => {
            const c = curves.get(Math.abs(id)) || [NaN, NaN];
            return id < 0 ? [c[1], c[0]] : c;
        });
        if (!ends.every((e, i) => e[1] === ends[(i + 1) % ends.length][0])) fail('Curve Loop ' + m[1] + ' is not closed');
    }
}

if (problems.length > 0) {
    console.error('GEO export test FAILED:\n  ' + problems.join('\n  '));
    process.exit(1);
}
console.log('GEO export test passed (' + Object.keys(cases).length + ' parameter sets)');
