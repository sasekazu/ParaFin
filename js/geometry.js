/**
 * geometry.js - Geometric model generation for ParaFin
 * 
 * This module handles:
 * - Parameter validation
 * - Boundary generation (ellipses and elliptical arcs)
 * - Region definition
 * - Coordinate system: origin at finger center, X: left-right, Y: dorsal-palmar (positive = dorsal)
 * 
 * Parameter notation follows Serhat et al. (2022), Fig. 5B:
 * - w_f: finger width
 * - h_f: finger height
 * - t_sc: stratum corneum thickness
 * - t_e: epidermis thickness
 * - t_d: dermis thickness
 * - w_b: bone width
 * - h_b: bone height
 * - e_b: bone vertical offset
 * - α_n: nail angular extent
 * - α_r: fingerprint angular extent
 * - λ_r: fingerprint wavelength
 * - h_r: fingerprint ridge height
 * - α_ed: epidermis-dermis interface angular extent (dermal papillae)
 * - λ_ed: epidermis-dermis interface wavelength
 * - h_ed: epidermis-dermis interface height
 * 
 * IMPORTANT: Tissue layer boundaries are true normal offsets of the finger outer ellipse E(θ).
 * A boundary at cumulative depth T below the outer surface is E(θ) − T·n̂(θ), where n̂(θ) is the
 * outward unit normal normalize(cosθ/rx, sinθ/ry), so every layer has constant thickness along
 * the normal. Such a curve is not an ellipse; it is stored as points sampled uniformly in θ, and
 * its width/height are nominal extents (outer dimension − 2T). T must stay below the minimum
 * radius of curvature of the outer ellipse, otherwise the offset folds (see validateParameters).
 */

const Geometry = (function() {
    'use strict';

    // Small epsilon for floating-point comparisons (e.g. ridgeHeight === 0)
    const EPS = 1e-10;

    // Epidermis at or below this (mm) collapses at the coordinate precision of the GEO export
    const MIN_EPIDERMIS_THICKNESS = 1e-5;

    // Default parameter values (based on Serhat et al. 2022, Fig. 5B)
    const DEFAULT_PARAMS = {
        fingerWidth: 20,
        fingerHeight: 14,
        stratumCorneumThickness: 0.1,
        epidermisThickness: 0.6,
        dermisThickness: 0.8,
        boneWidth: 6,
        boneHeight: 3,
        boneOffsetY: 2,
        nailAngularExtent: 108,  // Symmetric around dorsal apex (90°)
        fingerprintAngularExtent: 140,  // Palmar region extent (minimum)
        fingerprintWavelength: 0.5,     // Ridge wavelength in mm
        fingerprintRidgeHeight: 0.1,    // Ridge height in mm
        epidermisDermisAngularExtent: 140,  // Dermal papillae angular extent (minimum), independent of fingerprint
        epidermisDermisWavelength: 1.0,     // Dermal papillae wavelength (λ_ed) in mm
        epidermisDermisHeight: 0.2,         // Dermal papillae height (h_ed) in mm; 0 = smooth ellipse
        mesh: {
            fineSize: 0.05,
            bulkSize: 0.30,
            fineDistance: 0.10,
            transitionDistance: 0.60,
            distanceSampling: 200
        }
    };

    // Tissue colors for visualization
    const TISSUE_COLORS = {
        'stratum-corneum': '#FF8C00',  // Orange
        'epidermis': '#8B4513',        // Brown (SaddleBrown)
        'dermis': '#DB7093',           // Dark pink (PaleVioletRed)
        'subcutaneous': '#FFB6C1',     // Light pink
        'bone': '#A9A9A9',             // Gray (DarkGray)
        'nail': '#DAA520'              // Goldenrod (ochre)
    };

    /**
     * Get default parameters
     */
    function getDefaultParameters() {
        return { ...DEFAULT_PARAMS };
    }

    // Minimum gap (mm) required between nested boundaries so that no tissue region is pinched off
    const MIN_BOUNDARY_CLEARANCE = 0.01;

    /**
     * Smallest distance between two nested axis-aligned ellipses (negative when the inner one
     * pokes out). For nested convex curves this equals the minimum over all directions of the
     * difference between their support functions.
     * @param {number} outerRx - Outer semi-axis along x (outer ellipse centered at the origin)
     * @param {number} outerRy - Outer semi-axis along y
     * @param {number} innerRx - Inner semi-axis along x
     * @param {number} innerRy - Inner semi-axis along y
     * @param {number} innerOffsetY - Y offset of the inner ellipse center
     * @returns {number} Minimum clearance (mm)
     */
    function ellipseClearance(outerRx, outerRy, innerRx, innerRy, innerOffsetY = 0) {
        let clearance = Infinity;
        for (let i = 0; i < 1440; i++) {
            const phi = i * Math.PI / 720;
            const c = Math.cos(phi);
            const s = Math.sin(phi);
            clearance = Math.min(clearance,
                Math.hypot(outerRx * c, outerRy * s) - Math.hypot(innerRx * c, innerRy * s) - innerOffsetY * s);
        }
        return clearance;
    }

    /**
     * Validate parameters and return errors
     * @param {Object} params - Parameter object
     * @returns {Object} Object with valid flag and errors array
     */
    function validateParameters(params) {
        const errors = {};
        let isValid = true;

        // Check if all values are numbers (skip 'mesh' sub-object)
        for (const key in params) {
            if (key === 'mesh') continue;
            if (typeof params[key] !== 'number' || !isFinite(params[key])) {
                errors[key] = 'Must be a valid number';
                isValid = false;
            }
        }

        // If basic number validation fails, return early
        if (!isValid) {
            return { valid: false, errors };
        }

        // Positive value checks
        if (params.fingerWidth <= 0) {
            errors.fingerWidth = 'Must be greater than 0';
            isValid = false;
        }
        if (params.fingerHeight <= 0) {
            errors.fingerHeight = 'Must be greater than 0';
            isValid = false;
        }
        if (params.boneWidth <= 0) {
            errors.boneWidth = 'Must be greater than 0';
            isValid = false;
        }
        if (params.boneHeight <= 0) {
            errors.boneHeight = 'Must be greater than 0';
            isValid = false;
        }

        // Non-negative checks for tissue thicknesses
        if (params.stratumCorneumThickness < 0) {
            errors.stratumCorneumThickness = 'Cannot be negative';
            isValid = false;
        }
        if (params.epidermisThickness < 0) {
            errors.epidermisThickness = 'Cannot be negative';
            isValid = false;
        }
        if (params.epidermisThickness >= 0 && params.epidermisThickness <= MIN_EPIDERMIS_THICKNESS) {
            // The nail, the papillae and the ridge-bearing stratum corneum all sit on the epidermis;
            // without it the remaining boundaries touch or cross each other.
            errors.epidermisThickness = 'Must be greater than 0';
            isValid = false;
        }
        if (params.dermisThickness < 0) {
            errors.dermisThickness = 'Cannot be negative';
            isValid = false;
        }

        // Layer thickness consistency
        const totalLayerThickness = params.stratumCorneumThickness + 
                                   params.epidermisThickness + 
                                   params.dermisThickness;
        const minDimension = Math.min(params.fingerWidth, params.fingerHeight);
        
        if (totalLayerThickness * 2 >= minDimension) {
            const msg = 'Total tissue layers too thick for finger size';
            errors.stratumCorneumThickness = msg;
            errors.epidermisThickness = msg;
            errors.dermisThickness = msg;
            isValid = false;
        }

        // Fold guard for the normal-offset boundaries. An inward offset by T has a cusp and then folds
        // over itself as soon as T reaches the smallest radius of curvature of the finger outline.
        // For an ellipse that minimum is at the ends of the major axis: ρmin = (minor semi-axis)² /
        // (major semi-axis). Only the shallowest offending level is reported.
        if (isValid) {
            const rx = params.fingerWidth / 2;
            const ry = params.fingerHeight / 2;
            const minCurvatureRadius = Math.min(rx, ry) ** 2 / Math.max(rx, ry);
            const epidermisDepth = params.stratumCorneumThickness + params.epidermisThickness;
            const levels = [
                { depth: params.stratumCorneumThickness, keys: ['stratumCorneumThickness'] },
                { depth: epidermisDepth + params.epidermisDermisHeight / 2, keys: ['epidermisThickness', 'epidermisDermisHeight'] },
                { depth: epidermisDepth + params.dermisThickness, keys: ['dermisThickness'] }
            ];
            const folded = levels.find(level => level.depth >= minCurvatureRadius);
            if (folded) {
                for (const key of folded.keys) {
                    errors[key] = 'Cumulative layer depth reaches the minimum radius of curvature of the finger outline (normal offset would fold)';
                }
                isValid = false;
            }
        }

        // Bone placement validation (X offset fixed at 0)
        const boneOffsetX = 0;
        const boneLeftEdge = boneOffsetX - params.boneWidth / 2;
        const boneRightEdge = boneOffsetX + params.boneWidth / 2;
        const boneTopEdge = params.boneOffsetY + params.boneHeight / 2;
        const boneBottomEdge = params.boneOffsetY - params.boneHeight / 2;

        if (Math.abs(boneLeftEdge) >= params.fingerWidth / 2 || 
            Math.abs(boneRightEdge) >= params.fingerWidth / 2) {
            errors.boneWidth = 'Bone extends outside finger width';
            isValid = false;
        }
        if (Math.abs(boneTopEdge) >= params.fingerHeight / 2 || 
            Math.abs(boneBottomEdge) >= params.fingerHeight / 2) {
            errors.boneHeight = 'Bone extends outside finger height';
            errors.boneOffsetY = 'Bone extends outside finger height';
            isValid = false;
        }

        // The bone is exported as a hole of the subcutaneous region, so it must lie strictly
        // inside the dermis inner boundary, not merely inside the finger outline.
        if (isValid) {
            const clearance = ellipseClearance(
                params.fingerWidth / 2 - totalLayerThickness, params.fingerHeight / 2 - totalLayerThickness,
                params.boneWidth / 2, params.boneHeight / 2, params.boneOffsetY);
            if (clearance < MIN_BOUNDARY_CLEARANCE) {
                const msg = 'Bone must stay inside the dermis inner boundary';
                errors.boneWidth = msg;
                errors.boneHeight = msg;
                errors.boneOffsetY = msg;
                isValid = false;
            }
        }

        // Nail angle range validation
        if (params.nailAngularExtent < 0) {
            errors.nailAngularExtent = 'Cannot be negative';
            isValid = false;
        }
        if (params.nailAngularExtent > 180) {
            errors.nailAngularExtent = 'Cannot exceed 180°';
            isValid = false;
        }

        // Fingerprint parameter validation
        if (params.fingerprintAngularExtent < 0) {
            errors.fingerprintAngularExtent = 'Cannot be negative';
            isValid = false;
        }
        if (params.fingerprintAngularExtent > 180) {
            errors.fingerprintAngularExtent = 'Cannot exceed 180°';
            isValid = false;
        }
        
        if (params.fingerprintWavelength <= 0) {
            errors.fingerprintWavelength = 'Must be greater than 0';
            isValid = false;
        }
        if (params.fingerprintWavelength < 0.1) {
            errors.fingerprintWavelength = 'Minimum wavelength is 0.1 mm (to avoid excessive point count)';
            isValid = false;
        }
        
        if (params.fingerprintRidgeHeight < 0) {
            errors.fingerprintRidgeHeight = 'Cannot be negative';
            isValid = false;
        }
        // Ridge height upper limit
        const maxRidgeHeight = 0.2;
        if (params.fingerprintRidgeHeight > maxRidgeHeight) {
            errors.fingerprintRidgeHeight = `Cannot exceed ${maxRidgeHeight.toFixed(1)} mm`;
            isValid = false;
        }

        // Epidermis-dermis interface (dermal papillae) parameter validation
        if (params.epidermisDermisAngularExtent < 0) {
            errors.epidermisDermisAngularExtent = 'Cannot be negative';
            isValid = false;
        }
        if (params.epidermisDermisAngularExtent > 180) {
            errors.epidermisDermisAngularExtent = 'Cannot exceed 180°';
            isValid = false;
        }

        if (params.epidermisDermisWavelength <= 0) {
            errors.epidermisDermisWavelength = 'Must be greater than 0';
            isValid = false;
        }
        if (params.epidermisDermisWavelength < 0.1) {
            errors.epidermisDermisWavelength = 'Minimum wavelength is 0.1 mm (to avoid excessive point count)';
            isValid = false;
        }

        if (params.epidermisDermisHeight < 0) {
            errors.epidermisDermisHeight = 'Cannot be negative';
            isValid = false;
        }
        if (params.epidermisDermisHeight > EPS && params.epidermisDermisHeight >= params.epidermisThickness) {
            errors.epidermisDermisHeight = 'Must be less than epidermis thickness';
            isValid = false;
        }
        // Papillae are displaced by up to h_ed / 2 towards the dermis inner boundary as well
        if (isValid && params.epidermisDermisHeight > EPS) {
            const outerRx = params.fingerWidth / 2 - params.stratumCorneumThickness - params.epidermisThickness;
            const outerRy = params.fingerHeight / 2 - params.stratumCorneumThickness - params.epidermisThickness;
            const clearance = ellipseClearance(outerRx, outerRy,
                outerRx - params.dermisThickness, outerRy - params.dermisThickness);
            if (clearance - params.epidermisDermisHeight / 2 < MIN_BOUNDARY_CLEARANCE) {
                errors.epidermisDermisHeight = 'Half the height must be less than the dermis thickness';
                isValid = false;
            }
        }

        // Rounding up to an odd ridge / half-wave count can extend the palmar regions well beyond the
        // requested extent (long wavelengths in particular). They must not run into the nail.
        if (isValid) {
            const msg = 'Rounded-up region overlaps the nail; reduce wavelength or angular extent';
            const inner = params.stratumCorneumThickness + params.epidermisThickness;
            if (params.fingerprintRidgeHeight > EPS && !palmarRegionFits(
                params.fingerWidth / 2, params.fingerHeight / 2,
                params.fingerprintAngularExtent, params.fingerprintWavelength, params.nailAngularExtent)) {
                errors.fingerprintWavelength = msg;
                isValid = false;
            }
            if (params.epidermisDermisHeight > EPS && !palmarRegionFits(
                params.fingerWidth / 2 - inner, params.fingerHeight / 2 - inner,
                params.epidermisDermisAngularExtent, params.epidermisDermisWavelength / 2, params.nailAngularExtent)) {
                errors.epidermisDermisWavelength = msg;
                isValid = false;
            }
        }

        return { valid: isValid, errors };
    }

    /**
     * Validate mesh settings and return errors.
     * Error keys use 'meshFineSize', 'meshBulkSize', etc. to match DOM error element IDs.
     * When mesh.enabled is false, numeric validation is skipped (settings are inactive).
     * @param {Object} mesh - Mesh settings object
     * @returns {Object} { valid, errors }
     */
    function validateMeshSettings(mesh) {
        if (!mesh || typeof mesh !== 'object') {
            return { valid: false, errors: { meshFineSize: 'Mesh settings missing' } };
        }

        const errors = {};
        let isValid = true;

        const fineSizeOk = typeof mesh.fineSize === 'number' && isFinite(mesh.fineSize) && mesh.fineSize > 0;
        const bulkSizeOk = typeof mesh.bulkSize === 'number' && isFinite(mesh.bulkSize) && mesh.bulkSize > 0;
        const fineDistanceOk = typeof mesh.fineDistance === 'number' && isFinite(mesh.fineDistance) && mesh.fineDistance >= 0;

        if (!fineSizeOk) {
            errors.meshFineSize = 'Must be greater than 0';
            isValid = false;
        }
        if (!bulkSizeOk) {
            errors.meshBulkSize = 'Must be greater than 0';
            isValid = false;
        }
        if (fineSizeOk && bulkSizeOk && mesh.fineSize > mesh.bulkSize) {
            errors.meshFineSize = 'Fine size must not exceed bulk size';
            isValid = false;
        }
        if (!fineDistanceOk) {
            errors.meshFineDistance = 'Must be 0 or greater';
            isValid = false;
        }
        if (typeof mesh.transitionDistance !== 'number' || !isFinite(mesh.transitionDistance)) {
            errors.meshTransitionDistance = 'Must be a valid number';
            isValid = false;
        } else if (fineDistanceOk && mesh.transitionDistance <= mesh.fineDistance) {
            errors.meshTransitionDistance = 'Must be greater than fine-region distance';
            isValid = false;
        }
        if (typeof mesh.distanceSampling !== 'number' || !isFinite(mesh.distanceSampling) ||
                !Number.isInteger(mesh.distanceSampling) || mesh.distanceSampling < 10) {
            errors.meshDistanceSampling = 'Must be an integer \u2265 10';
            isValid = false;
        }

        return { valid: isValid, errors };
    }

    /**
     * Generate ellipse boundary
     * @param {string} id - Boundary ID
     * @param {string} tissueType - Tissue type
     * @param {number} centerX - Center X coordinate (mm)
     * @param {number} centerY - Center Y coordinate (mm)
     * @param {number} width - Ellipse width (mm)
     * @param {number} height - Ellipse height (mm)
     * @returns {Object} Boundary object
     */
    function createEllipseBoundary(id, tissueType, centerX, centerY, width, height) {
        return {
            id,
            type: 'ellipse',
            tissueType,
            center: [centerX, centerY],
            width,
            height
        };
    }

    /**
     * Sample the inward normal offset of an ellipse: E(θ) − T·n̂(θ), where n̂(θ) is the outward unit
     * normal normalize(cosθ/rx, sinθ/ry). Samples are uniform in θ (index i ↔ θ = i/totalPoints · 360°).
     * @param {number} centerX - Center X coordinate (mm)
     * @param {number} centerY - Center Y coordinate (mm)
     * @param {number} rx - Semi-axis of the outer ellipse along x (mm)
     * @param {number} ry - Semi-axis of the outer ellipse along y (mm)
     * @param {number} thickness - Offset distance T, i.e. cumulative depth below the outer ellipse (mm)
     * @param {number} totalPoints - Number of samples
     * @returns {Array<{x: number, y: number}>} Sampled points (closed curve, first point not repeated)
     */
    function sampleNormalOffsetPoints(centerX, centerY, rx, ry, thickness, totalPoints) {
        const points = [];
        for (let i = 0; i < totalPoints; i++) {
            const theta = (i / totalPoints) * 2 * Math.PI;
            const nx = Math.cos(theta) / rx;
            const ny = Math.sin(theta) / ry;
            const nMag = Math.sqrt(nx * nx + ny * ny);
            points.push({
                x: centerX + rx * Math.cos(theta) - thickness * nx / nMag,
                y: centerY + ry * Math.sin(theta) - thickness * ny / nMag
            });
        }
        return points;
    }

    /**
     * Generate a boundary at constant depth below the outer ellipse (true normal offset)
     * @param {string} id - Boundary ID
     * @param {string} tissueType - Tissue type
     * @param {number} centerX - Center X coordinate (mm)
     * @param {number} centerY - Center Y coordinate (mm)
     * @param {number} rx - Semi-axis of the outer ellipse along x (mm)
     * @param {number} ry - Semi-axis of the outer ellipse along y (mm)
     * @param {number} thickness - Cumulative depth below the outer ellipse (mm)
     * @param {number} nominalWidth - Extent of the offset curve along x (mm)
     * @param {number} nominalHeight - Extent of the offset curve along y (mm)
     * @param {number} [totalPoints=720] - Number of samples
     * @returns {Object} Boundary object
     */
    function createOffsetBoundary(id, tissueType, centerX, centerY, rx, ry, thickness, nominalWidth, nominalHeight, totalPoints) {
        return {
            id,
            type: 'parametric-curve',
            tissueType,
            center: [centerX, centerY],
            width: nominalWidth,
            height: nominalHeight,
            points: sampleNormalOffsetPoints(centerX, centerY, rx, ry, thickness, totalPoints || 720)
        };
    }

    /**
     * Generate elliptical arc boundary (for nail)
     * @param {string} id - Boundary ID
     * @param {string} tissueType - Tissue type
     * @param {number} centerX - Center X coordinate (mm)
     * @param {number} centerY - Center Y coordinate (mm)
     * @param {number} baseWidth - Base ellipse width (mm)
     * @param {number} baseHeight - Base ellipse height (mm)
     * @param {number} thickness - Arc thickness (mm)
     * @param {number} startAngle - Start angle (degrees)
     * @param {number} endAngle - End angle (degrees)
     * @returns {Object} Boundary object
     */
    function createEllipticalArcBoundary(id, tissueType, centerX, centerY, baseWidth, baseHeight, thickness, startAngle, endAngle) {
        return {
            id,
            type: 'elliptical-arc',
            tissueType,
            center: [centerX, centerY],
            baseEllipseWidth: baseWidth,
            baseEllipseHeight: baseHeight,
            thickness,
            startAngle,
            endAngle
        };
    }

    /**
     * Generate region definition
     * @param {string} id - Region ID
     * @param {string} name - Display name
     * @param {string} tissueType - Tissue type
     * @param {string} outerBoundary - Outer boundary ID
     * @param {string|null} innerBoundary - Inner boundary ID (null if none)
     * @param {Array|null} excludeBoundaries - Array of boundary IDs to exclude (null if none)
     * @returns {Object} Region object
     */
    function createRegion(id, name, tissueType, outerBoundary, innerBoundary = null, excludeBoundaries = null) {
        const region = {
            id,
            name,
            tissueType,
            outerBoundary,
            color: TISSUE_COLORS[tissueType]
        };
        
        if (innerBoundary) {
            region.innerBoundary = innerBoundary;
        }
        
        if (excludeBoundaries) {
            region.excludeBoundaries = excludeBoundaries;
        }
        
        return region;
    }

    // Number of angular subdivisions used to numerically integrate the ellipse arc-length
    // element ds/dθ = sqrt(a²sin²θ + b²cos²θ) via the trapezoidal rule (0.1° per step).
    const ARC_LENGTH_TABLE_DIVISIONS = 3600;

    /**
     * Build a cumulative arc-length table for the reference ellipse x = a cos θ, y = b sin θ,
     * θ ∈ [0, 2π], via trapezoidal-rule numerical integration of ds/dθ = sqrt(a²sin²θ + b²cos²θ).
     * @param {number} a - Semi-axis along x
     * @param {number} b - Semi-axis along y
     * @returns {{thetas: number[], cumulativeArcLength: number[], circumference: number}}
     */
    function buildEllipseArcLengthTable(a, b) {
        const n = ARC_LENGTH_TABLE_DIVISIONS;
        const dTheta = (2 * Math.PI) / n;
        const thetas = new Array(n + 1);
        const cumulativeArcLength = new Array(n + 1);

        const dsdTheta = (theta) => {
            const sinT = Math.sin(theta);
            const cosT = Math.cos(theta);
            return Math.sqrt(a * a * sinT * sinT + b * b * cosT * cosT);
        };

        thetas[0] = 0;
        cumulativeArcLength[0] = 0;
        let prevDeriv = dsdTheta(0);
        for (let i = 1; i <= n; i++) {
            const theta = i * dTheta;
            const deriv = dsdTheta(theta);
            cumulativeArcLength[i] = cumulativeArcLength[i - 1] + 0.5 * (prevDeriv + deriv) * dTheta;
            thetas[i] = theta;
            prevDeriv = deriv;
        }

        return { thetas, cumulativeArcLength, circumference: cumulativeArcLength[n] };
    }

    /**
     * Same as buildEllipseArcLengthTable(), but for the inward normal offset (distance t) of the
     * ellipse, still parameterized by the ellipse angle θ. Offsetting scales the arc-length element
     * by (1 − t·κ(θ)), where κ(θ) = ab / (a²sin²θ + b²cos²θ)^(3/2) is the curvature of the ellipse.
     * @param {number} a - Semi-axis of the outer ellipse along x
     * @param {number} b - Semi-axis of the outer ellipse along y
     * @param {number} t - Offset distance (must stay below the minimum radius of curvature)
     * @returns {{thetas: number[], cumulativeArcLength: number[], circumference: number}}
     */
    function buildOffsetEllipseArcLengthTable(a, b, t) {
        const n = ARC_LENGTH_TABLE_DIVISIONS;
        const dTheta = (2 * Math.PI) / n;
        const thetas = new Array(n + 1);
        const cumulativeArcLength = new Array(n + 1);

        const dsdTheta = (theta) => {
            const sinT = Math.sin(theta);
            const cosT = Math.cos(theta);
            const speed = Math.sqrt(a * a * sinT * sinT + b * b * cosT * cosT);
            const curvature = a * b / (speed * speed * speed);
            return speed * (1 - t * curvature);
        };

        thetas[0] = 0;
        cumulativeArcLength[0] = 0;
        let prevDeriv = dsdTheta(0);
        for (let i = 1; i <= n; i++) {
            const theta = i * dTheta;
            const deriv = dsdTheta(theta);
            cumulativeArcLength[i] = cumulativeArcLength[i - 1] + 0.5 * (prevDeriv + deriv) * dTheta;
            thetas[i] = theta;
            prevDeriv = deriv;
        }

        return { thetas, cumulativeArcLength, circumference: cumulativeArcLength[n] };
    }

    /**
     * Interpolate cumulative arc length at a given angle (degrees, normalized to [0, 360))
     * from a table built by buildEllipseArcLengthTable().
     */
    function angleDegToArcLength(table, angleDeg) {
        let angle = angleDeg % 360;
        if (angle < 0) angle += 360;
        const n = ARC_LENGTH_TABLE_DIVISIONS;
        const dTheta = (2 * Math.PI) / n;
        const idxFloat = (angle * Math.PI / 180) / dTheta;
        const idx0 = Math.min(n - 1, Math.floor(idxFloat));
        const idx1 = idx0 + 1;
        const frac = idxFloat - idx0;
        const { cumulativeArcLength } = table;
        return cumulativeArcLength[idx0] + frac * (cumulativeArcLength[idx1] - cumulativeArcLength[idx0]);
    }

    /**
     * Same as angleDegToArcLength(), but accepts angles outside [0, 360) (negative, or beyond
     * 360°) by unwrapping through whole-circumference multiples, so arc length stays
     * monotonically increasing with angle across the 0°/360° period boundary.
     */
    function angleDegToArcLengthUnwrapped(table, angleDeg) {
        const wraps = Math.floor(angleDeg / 360);
        const angleMod = angleDeg - wraps * 360;
        return wraps * table.circumference + angleDegToArcLength(table, angleMod);
    }

    /**
     * Inverse lookup: given a target cumulative arc length s (clamped to [0, circumference]),
     * find the corresponding angle (degrees) via binary search over the table plus linear
     * interpolation between the bracketing samples.
     */
    function arcLengthToAngleDeg(table, s) {
        const arr = table.cumulativeArcLength;
        let lo = 0;
        let hi = arr.length - 1;
        const clamped = Math.min(Math.max(s, arr[0]), arr[hi]);
        while (hi - lo > 1) {
            const mid = (lo + hi) >> 1;
            if (arr[mid] <= clamped) {
                lo = mid;
            } else {
                hi = mid;
            }
        }
        const s0 = arr[lo];
        const s1 = arr[hi];
        const frac = (s1 > s0) ? (clamped - s0) / (s1 - s0) : 0;
        const thetaRad = table.thetas[lo] + frac * (table.thetas[hi] - table.thetas[lo]);
        return thetaRad * 180 / Math.PI;
    }

    /**
     * Smallest odd number of `unit`-long segments covering at least arcLength
     * (odd, so that a peak sits at the palmar center).
     */
    function oddCountCovering(arcLength, unit) {
        const count = Math.ceil(arcLength / unit);
        return (count % 2 === 0) ? count + 1 : count;
    }

    /**
     * Whether the palmar region, after rounding up to an odd number of units, still fits on the
     * part of the ellipse that is not covered by the nail.
     * @param {number} rx - Semi-axis along x
     * @param {number} ry - Semi-axis along y
     * @param {number} angularExtent - Requested angular extent (degrees, centered at 270°)
     * @param {number} unit - Segment length: λ_r for ridges, λ_ed / 2 for papillae
     * @param {number} nailExtent - Nail angular extent (degrees, centered at 90°)
     * @returns {boolean}
     */
    function palmarRegionFits(rx, ry, angularExtent, unit, nailExtent) {
        const table = buildEllipseArcLengthTable(rx, ry);
        const arcAroundPalmarCenter = (extent) =>
            angleDegToArcLengthUnwrapped(table, 270 + extent / 2) - angleDegToArcLengthUnwrapped(table, 270 - extent / 2);
        const actual = oddCountCovering(arcAroundPalmarCenter(angularExtent), unit) * unit;
        // Keep 0.05° free on each side so that no near-zero-length arc remains next to the nail
        return actual <= arcAroundPalmarCenter(360 - nailExtent - 0.1);
    }

    /**
     * Generate fingerprint boundary pair (outer surface and stratum corneum inner surface)
     * with phase-matched ridges to ensure constant thickness along normals.
     * 
     * Ridges are defined with integer periods, smoothly transitioning at boundaries:
     * - d(s) = h_r / 2 * (1 + cos(2πs / λ_r))
     * - At palmar center (s=0): d = h_r (ridge peak)
     * - At period boundaries (s = ±nλ/2): d = 0 and dd/ds = 0 (smooth connection to ellipse)
     * - Ridge count is odd, with ridge peak at palmar center (270°)
     * - Angular extent is expanded to fit integer periods symmetrically
     * 
     * @param {number} centerX - Center X coordinate
     * @param {number} centerY - Center Y coordinate
     * @param {number} outerWidth - Outer boundary width
     * @param {number} outerHeight - Outer boundary height
     * @param {number} stratumCorneumThickness - Stratum corneum thickness (t_sc)
     * @param {number} angularExtent - Minimum fingerprint angular extent (α_r, requested)
     * @param {number} wavelength - Fingerprint wavelength (λ_r)
     * @param {number} ridgeHeight - Fingerprint ridge height (h_r)
     * @returns {Object} Object with outerBoundary, innerBoundary, and metadata
     */
    function generateFingerprintBoundariesPair(centerX, centerY, outerWidth, outerHeight, stratumCorneumThickness, angularExtent, wavelength, ridgeHeight) {
        const rx_outer = outerWidth / 2;
        const ry_outer = outerHeight / 2;

        // Build a cumulative arc-length table for the outer reference ellipse via numerical
        // integration of ds/dθ = sqrt(rx²sin²θ + ry²cos²θ) (trapezoidal rule, 0.1° steps).
        // Computed unconditionally so palmar layout metadata is always available.
        const arcTable = buildEllipseArcLengthTable(rx_outer, ry_outer);
        const circumference = arcTable.circumference;

        // Palmar region is centered at 270° (bottom of ellipse, -Y direction)
        const palmarCenter = 270; // degrees

        // Actual arc length spanned by the user-requested angular range (centered at 270°),
        // read from the numerically-integrated cumulative arc-length table.
        const requestedStartAngle = palmarCenter - angularExtent / 2;
        const requestedEndAngle = palmarCenter + angularExtent / 2;
        const requestedArcLength = angleDegToArcLengthUnwrapped(arcTable, requestedEndAngle) -
            angleDegToArcLengthUnwrapped(arcTable, requestedStartAngle);

        // Minimum ridge count satisfying the requested extent, rounded up to the nearest odd
        // number (so ridge peak is at palmar center)
        const ridgeCount = oddCountCovering(requestedArcLength, wavelength);

        // Actual arc length with integer periods
        const actualArcLength = ridgeCount * wavelength;
        const halfActualArcLength = actualArcLength / 2;

        // Arc length at palmar center (reference point for phase = 0, and for locating the
        // actual start/end angles below)
        const palmarCenterArcLength = angleDegToArcLength(arcTable, palmarCenter);

        // Locate the angles ±actualArcLength/2 away from the palmar center along the ellipse,
        // via inverse (arc length → angle) lookup on the same cumulative table. This correctly
        // accounts for arc length wrapping around the 0°/360° boundary near the palmar center.
        const sStart = palmarCenterArcLength - halfActualArcLength;
        const sEnd = palmarCenterArcLength + halfActualArcLength;

        const palmarStart = (sStart >= 0)
            ? arcLengthToAngleDeg(arcTable, sStart)
            : arcLengthToAngleDeg(arcTable, sStart + circumference) - 360;

        const palmarEnd = (sEnd <= circumference)
            ? arcLengthToAngleDeg(arcTable, sEnd)
            : arcLengthToAngleDeg(arcTable, sEnd - circumference) + 360;

        // Actual angular extent achieved, derived from the arc-length table (not a linear
        // angle/arc-length relation)
        const actualAngularExtent = palmarEnd - palmarStart;

        // If ridgeHeight is effectively 0, return a plain outer ellipse and its smooth normal offset.
        // Full layout metadata (palmarStart, palmarEnd) is included so the exporter
        // can use the same segmented-boundary topology regardless of ridge amplitude.
        if (ridgeHeight <= EPS) {
            return {
                outerBoundary: createEllipseBoundary('finger-outer', 'outer-boundary', centerX, centerY, outerWidth, outerHeight),
                innerBoundary: createOffsetBoundary('stratum-corneum-inner', 'stratum-corneum-inner', centerX, centerY,
                    rx_outer, ry_outer, stratumCorneumThickness,
                    outerWidth - 2 * stratumCorneumThickness, outerHeight - 2 * stratumCorneumThickness),
                metadata: {
                    requestedAngularExtent: angularExtent,
                    actualAngularExtent: actualAngularExtent,
                    ridgeCount: ridgeCount,
                    palmarCenter: palmarCenter,
                    palmarStart: palmarStart,
                    palmarEnd: palmarEnd
                }
            };
        }

        // Use ~15 points per wavelength for smooth visualization
        const pointsPerWavelength = 15;
        const estimatedWavelengthCount = circumference / wavelength;
        const totalPoints = Math.max(100, Math.ceil(estimatedWavelengthCount * pointsPerWavelength));

        const outerPoints = [];
        const innerPoints = [];

        // Generate points around the ellipse
        for (let i = 0; i < totalPoints; i++) {
            const theta = (i / totalPoints) * 360; // degrees
            const thetaRad = theta * Math.PI / 180;

            // Base ellipse point on outer reference ellipse
            const x0_outer = rx_outer * Math.cos(thetaRad);
            const y0_outer = ry_outer * Math.sin(thetaRad);

            // Arc length up to this point, read from the numerically-integrated cumulative
            // arc-length table (not a uniform-parameter approximation)
            const s_outer = angleDegToArcLength(arcTable, theta);

            // Arc length relative to palmar center
            let s_relative = s_outer - palmarCenterArcLength;
            // Normalize to [-circumference/2, circumference/2]
            if (s_relative > circumference / 2) {
                s_relative -= circumference;
            } else if (s_relative < -circumference / 2) {
                s_relative += circumference;
            }

            // Calculate outward normal vector for outer ellipse
            // For ellipse (rx*cos(θ), ry*sin(θ)), the outward normal is proportional to (cos(θ)/rx, sin(θ)/ry)
            const nx = Math.cos(thetaRad) / rx_outer;
            const ny = Math.sin(thetaRad) / ry_outer;
            const nMag = Math.sqrt(nx * nx + ny * ny);
            const nxNorm = nx / nMag;
            const nyNorm = ny / nMag;

            // Check if this point is in the fingerprint region, using the signed arc length
            // from the palmar center (matches ±actualArcLength/2 exactly, and naturally
            // handles wrap-around across the 270° palmar center without a separate branch)
            const inFingerprintRegion = (s_relative >= -halfActualArcLength && s_relative <= halfActualArcLength);

            // Calculate displacement: d(s) = h_r / 2 * (1 - cos(2πs / λ_r))
            // At palmar center (s_relative = 0), we want a ridge peak (d = h_r)
            // Standard formula gives d(0) = 0 (valley), so shift phase by π:
            // d(s) = h_r / 2 * (1 - cos(2πs / λ_r + π)) = h_r / 2 * (1 + cos(2πs / λ_r))
            // This ensures d = 0 and dd/ds = 0 at period boundaries (s = ±nλ/2)
            let displacement = 0;
            if (inFingerprintRegion && ridgeHeight > 0) {
                const phase = 2 * Math.PI * s_relative / wavelength;
                displacement = (ridgeHeight / 2) * (1 + Math.cos(phase));
            }
            
            // Outer surface = base + displacement * n
            const x_outer = x0_outer + displacement * nxNorm;
            const y_outer = y0_outer + displacement * nyNorm;
            
            // Inner surface = outer surface - t_sc * n (constant thickness along normal)
            const x_inner = x_outer - stratumCorneumThickness * nxNorm;
            const y_inner = y_outer - stratumCorneumThickness * nyNorm;
            
            outerPoints.push({ x: centerX + x_outer, y: centerY + y_outer });
            innerPoints.push({ x: centerX + x_inner, y: centerY + y_inner });
        }
        
        return {
            outerBoundary: {
                id: 'finger-outer',
                type: 'parametric-curve',
                tissueType: 'outer-boundary',
                center: [centerX, centerY],
                width: outerWidth,
                height: outerHeight,
                points: outerPoints
            },
            innerBoundary: {
                id: 'stratum-corneum-inner',
                type: 'parametric-curve',
                tissueType: 'stratum-corneum-inner',
                center: [centerX, centerY],
                width: outerWidth - 2 * stratumCorneumThickness,
                height: outerHeight - 2 * stratumCorneumThickness,
                points: innerPoints
            },
            metadata: {
                requestedAngularExtent: angularExtent,
                actualAngularExtent: actualAngularExtent,
                ridgeCount: ridgeCount,
                palmarCenter: palmarCenter,
                palmarStart: palmarStart,
                palmarEnd: palmarEnd
            }
        };
    }

    /**
     * Generate epidermis-inner boundary with dermal papillae (epidermis-dermis interface ridges).
     *
     * Unlike generateFingerprintBoundariesPair() (which uses an always-non-negative waveform),
     * the dermal papillae here use a signed sinusoidal displacement around the base epidermis-inner
     * curve B(θ) = E(θ) − T·n̂(θ) (normal offset of the outer ellipse), driven by its own independent angular extent / wavelength / height parameters
     * (NOT the fingerprint parameters):
     * - epidermisDermisHeight (h_ed) is the peak-to-peak height: -h_ed/2 <= d(s) <= h_ed/2
     * - d(s) = h_ed / 2 * cos(2π s_relative / λ_ed), where s_relative is the signed arc length
     *   from the palmar center (s_relative = 0 at 270°)
     * - At palmar center (s_relative = 0): d = +h_ed/2 (positive peak, displaced along outward
     *   normal, i.e. dermis protrudes toward the epidermis side)
     * - At the two ends of the applied region: d = 0 (zero-crossing connection to the
     *   base curve)
     * - The applied region is built from an odd number of half-waves (each of length λ_ed/2) so
     *   that the center is always a positive peak and both ends are always zero-crossings.
     * - The requested angular extent is expanded as needed (in half-wave steps) so that the
     *   actual applied arc length ends exactly on a zero-crossing.
     *
     * When papillaHeight (h_ed) <= EPS, returns the smooth base curve.
     *
     * @param {number} centerX - Center X coordinate
     * @param {number} centerY - Center Y coordinate
     * @param {number} outerWidth - Finger outer ellipse width
     * @param {number} outerHeight - Finger outer ellipse height
     * @param {number} cumulativeThickness - Depth T of the base curve below the outer ellipse (t_sc + t_e)
     * @param {number} angularExtent - Minimum dermal papillae angular extent (α_ed, requested)
     * @param {number} wavelength - Dermal papillae wavelength (λ_ed)
     * @param {number} papillaHeight - Dermal papillae peak-to-peak height (h_ed)
     * @returns {Object} Object with boundary and metadata
     */
    function generateEpidermisDermisBoundary(centerX, centerY, outerWidth, outerHeight, cumulativeThickness, angularExtent, wavelength, papillaHeight) {
        const rx = outerWidth / 2;
        const ry = outerHeight / 2;
        const nominalWidth = outerWidth - 2 * cumulativeThickness;
        const nominalHeight = outerHeight - 2 * cumulativeThickness;

        // Build a cumulative arc-length table for the base epidermis-inner curve (normal offset of
        // the outer ellipse) via numerical integration (trapezoidal rule, 0.1° steps).
        const arcTable = buildOffsetEllipseArcLengthTable(rx, ry, cumulativeThickness);
        const circumference = arcTable.circumference;

        // Palmar region is centered at 270° (bottom of ellipse, -Y direction)
        const palmarCenter = 270; // degrees

        // Actual arc length spanned by the user-requested angular range (centered at 270°),
        // read from the numerically-integrated cumulative arc-length table.
        const requestedStartAngle = palmarCenter - angularExtent / 2;
        const requestedEndAngle = palmarCenter + angularExtent / 2;
        const requestedArcLength = angleDegToArcLengthUnwrapped(arcTable, requestedEndAngle) -
            angleDegToArcLengthUnwrapped(arcTable, requestedStartAngle);

        // Find the minimum number of half-waves (each of length wavelength/2) whose total
        // length reaches at least the requested arc length.
        const halfWavelength = wavelength / 2;
        // Force an odd half-wave count: this guarantees a positive peak at the palmar center
        // (phase = 0) and a zero-crossing at both ends of the applied region (phase = ±nπ/2 with
        // n odd), so the waveform has a zero-crossing connection to the base curve.
        const halfWaveCount = oddCountCovering(requestedArcLength, halfWavelength);

        // Actual arc length spanned by the applied region (may be slightly larger than requested
        // so that it ends exactly on a zero-crossing)
        const actualArcLength = halfWaveCount * wavelength / 2;
        const halfActualArcLength = actualArcLength / 2;

        // Retain "ridgeCount" as the metadata field name for compatibility with existing
        // consumers (exporter, etc.); it now holds the (odd) half-wave count.
        const ridgeCount = halfWaveCount;

        // Arc length at palmar center (reference point for phase = 0, and for locating the
        // actual start/end angles below)
        const palmarCenterArcLength = angleDegToArcLength(arcTable, palmarCenter);

        // Locate the angles ±actualArcLength/2 away from the palmar center along the ellipse,
        // via inverse (arc length → angle) lookup on the same cumulative table. This correctly
        // accounts for arc length wrapping around the 0°/360° boundary near the palmar center.
        const sStart = palmarCenterArcLength - halfActualArcLength;
        const sEnd = palmarCenterArcLength + halfActualArcLength;

        const palmarStart = (sStart >= 0)
            ? arcLengthToAngleDeg(arcTable, sStart)
            : arcLengthToAngleDeg(arcTable, sStart + circumference) - 360;

        const palmarEnd = (sEnd <= circumference)
            ? arcLengthToAngleDeg(arcTable, sEnd)
            : arcLengthToAngleDeg(arcTable, sEnd - circumference) + 360;

        // Actual angular extent achieved, derived from the arc-length table (not a linear
        // angle/arc-length relation)
        const actualAngularExtent = palmarEnd - palmarStart;

        // If papillaHeight is effectively 0, return the smooth base curve.
        // Full layout metadata (palmarStart, palmarEnd) is included so the exporter
        // can use the same segmented-boundary topology regardless of papilla amplitude.

        if (papillaHeight <= EPS) {
            return {
                boundary: createOffsetBoundary('epidermis-inner', 'epidermis-inner', centerX, centerY,
                    rx, ry, cumulativeThickness, nominalWidth, nominalHeight),
                metadata: {
                    requestedAngularExtent: angularExtent,
                    actualAngularExtent: actualAngularExtent,
                    ridgeCount: ridgeCount,
                    palmarCenter: palmarCenter,
                    palmarStart: palmarStart,
                    palmarEnd: palmarEnd
                }
            };
        }

        // Use ~15 points per wavelength for smooth visualization
        const pointsPerWavelength = 15;
        const estimatedWavelengthCount = circumference / wavelength;
        const totalPoints = Math.max(100, Math.ceil(estimatedWavelengthCount * pointsPerWavelength));

        // Base curve points B(θ) = E(θ) − T·n̂(θ)
        const basePoints = sampleNormalOffsetPoints(centerX, centerY, rx, ry, cumulativeThickness, totalPoints);
        const points = [];

        for (let i = 0; i < totalPoints; i++) {
            const theta = (i / totalPoints) * 360; // degrees
            const thetaRad = theta * Math.PI / 180;

            // Arc length up to this point, read from the numerically-integrated cumulative
            // arc-length table (not a uniform-parameter approximation)
            const s = angleDegToArcLength(arcTable, theta);

            // Arc length relative to palmar center
            let s_relative = s - palmarCenterArcLength;
            if (s_relative > circumference / 2) {
                s_relative -= circumference;
            } else if (s_relative < -circumference / 2) {
                s_relative += circumference;
            }

            // Outward unit normal of the outer ellipse at θ (also normal to the offset curve)
            const nx = Math.cos(thetaRad) / rx;
            const ny = Math.sin(thetaRad) / ry;
            const nMag = Math.sqrt(nx * nx + ny * ny);
            const nxNorm = nx / nMag;
            const nyNorm = ny / nMag;

            // Check if this point is within the applied papillae region, using the signed
            // arc length from the palmar center (s_relative) rather than the angle theta,
            // per requirement 9. The applied region spans [-actualArcLength/2, +actualArcLength/2].
            const inPapillaRegion = (s_relative >= -halfActualArcLength && s_relative <= halfActualArcLength);

            // Displacement: signed sine wave around the base curve.
            // d(s) = h_ed / 2 * cos(2π s_relative / λ_ed)
            // At s_relative = 0 (palmar center): d = +h_ed/2 (positive peak)
            // At s_relative = ±halfActualArcLength (region ends): d = 0 (zero-crossing, since
            // the region length is an odd number of half-wavelengths).
            // Displaced along the outward normal, i.e. dermis protrudes toward epidermis side
            // for positive displacement, and recedes toward dermis side for negative displacement.
            let displacement = 0;
            if (inPapillaRegion && papillaHeight > 0) {
                // Explicitly zero at the region boundary to avoid floating-point step artifacts.
                if (Math.abs(Math.abs(s_relative) - halfActualArcLength) < 1e-9) {
                    displacement = 0;
                } else {
                    const phase = 2 * Math.PI * s_relative / wavelength;
                    displacement = (papillaHeight / 2) * Math.cos(phase);
                }
            }

            points.push({
                x: basePoints[i].x + displacement * nxNorm,
                y: basePoints[i].y + displacement * nyNorm
            });
        }

        return {
            boundary: {
                id: 'epidermis-inner',
                type: 'parametric-curve',
                tissueType: 'epidermis-inner',
                center: [centerX, centerY],
                width: nominalWidth,
                height: nominalHeight,
                points: points
            },
            metadata: {
                requestedAngularExtent: angularExtent,
                actualAngularExtent: actualAngularExtent,
                ridgeCount: ridgeCount,
                palmarCenter: palmarCenter,
                palmarStart: palmarStart,
                palmarEnd: palmarEnd
            }
        };
    }

    /**
     * Generate complete geometric model from parameters
     * All tissue layer boundaries are true normal offsets of the finger outer ellipse
     * @param {Object} params - Parameter object
     * @returns {Object} Geometric model with boundaries and regions
     */
    function generateGeometry(params) {
        const boundaries = [];
        const regions = [];

        // Calculate radii from outer boundary
        const outerRx = params.fingerWidth / 2;
        const outerRy = params.fingerHeight / 2;

        // 1 & 2. Generate finger outer boundary and stratum corneum inner boundary as a phase-matched pair
        // This ensures the fingerprint ridges and valleys are perfectly aligned with constant t_sc thickness
        const fingerprintPair = generateFingerprintBoundariesPair(
            0, 0,
            params.fingerWidth,
            params.fingerHeight,
            params.stratumCorneumThickness,
            params.fingerprintAngularExtent,
            params.fingerprintWavelength,
            params.fingerprintRidgeHeight
        );
        boundaries.push(fingerprintPair.outerBoundary);
        boundaries.push(fingerprintPair.innerBoundary);

        // 3. Epidermis inner boundary (cumulative thickness from outer radius), with optional
        // dermal papillae (epidermis-dermis interface ridges), driven by independent angular
        // extent / wavelength / height parameters (not the fingerprint parameters above).
        const epidermisDermisResult = generateEpidermisDermisBoundary(
            0, 0,
            params.fingerWidth,
            params.fingerHeight,
            params.stratumCorneumThickness + params.epidermisThickness,
            params.epidermisDermisAngularExtent,
            params.epidermisDermisWavelength,
            params.epidermisDermisHeight
        );
        boundaries.push(epidermisDermisResult.boundary);

        // 4. Dermis inner boundary (normal offset by the cumulative thickness; dermisInnerRx/Ry are
        // its nominal semi-axes)
        const dermisInnerRx = outerRx - params.stratumCorneumThickness - params.epidermisThickness - params.dermisThickness;
        const dermisInnerRy = outerRy - params.stratumCorneumThickness - params.epidermisThickness - params.dermisThickness;
        const dermisInner = createOffsetBoundary(
            'dermis-inner',
            'dermis-inner',
            0, 0,
            outerRx, outerRy,
            params.stratumCorneumThickness + params.epidermisThickness + params.dermisThickness,
            dermisInnerRx * 2,
            dermisInnerRy * 2
        );
        boundaries.push(dermisInner);

        // 5. Bone boundary (independent ellipse with Y offset, X fixed at 0)
        const bone = createEllipseBoundary(
            'bone',
            'bone',
            0,  // boneOffsetX fixed at 0
            params.boneOffsetY,
            params.boneWidth,
            params.boneHeight
        );
        boundaries.push(bone);

        // 6. Nail boundary (elliptical arc)
        // Nail thickness = stratum corneum + epidermis (nail replaces these layers)
        const nailThickness = params.stratumCorneumThickness + params.epidermisThickness;
        // Nail angle is symmetric around dorsal apex (90°)
        const nailStartAngle = 90 - params.nailAngularExtent / 2;
        const nailEndAngle = 90 + params.nailAngularExtent / 2;
        const nail = createEllipticalArcBoundary(
            'nail',
            'nail',
            0, 0,
            params.fingerWidth,
            params.fingerHeight,
            nailThickness,
            nailStartAngle,
            nailEndAngle
        );
        boundaries.push(nail);

        // Create regions
        // Drawing order: innermost to outermost, then independent regions, then axes

        // 1. Subcutaneous tissue (dermis-inner interior, excluding bone)
        regions.push(createRegion(
            'subcutaneous-region',
            'Subcutaneous Tissue',
            'subcutaneous',
            'dermis-inner',
            null,
            ['bone']
        ));

        // 2. Dermis layer
        regions.push(createRegion(
            'dermis-region',
            'Dermis',
            'dermis',
            'epidermis-inner',
            'dermis-inner'
        ));

        // 3. Epidermis layer
        regions.push(createRegion(
            'epidermis-region',
            'Epidermis',
            'epidermis',
            'stratum-corneum-inner',
            'epidermis-inner'
        ));

        // 4. Stratum corneum layer
        regions.push(createRegion(
            'stratum-corneum-region',
            'Stratum Corneum',
            'stratum-corneum',
            'finger-outer',
            'stratum-corneum-inner'
        ));

        // 5. Bone (independent region)
        regions.push(createRegion(
            'bone-region',
            'Bone',
            'bone',
            'bone'
        ));

        // 6. Nail (independent region)
        regions.push(createRegion(
            'nail-region',
            'Nail',
            'nail',
            'nail'
        ));

        return {
            boundaries,
            regions,
            fingerprintMetadata: fingerprintPair.metadata,
            epidermisDermisMetadata: epidermisDermisResult.metadata
        };
    }

    // Public API
    return {
        getDefaultParameters,
        validateParameters,
        validateMeshSettings,
        generateGeometry,
        TISSUE_COLORS
    };
})();
