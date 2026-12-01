import * as THREE from 'three';
import type { AblationEllipsoid } from './coverage';
import type { VesselSegment } from './collision';

export interface UltrasoundSectorBounds {
  kind?: 'sector';
  nearRadiusMm: number;
  farRadiusMm: number;
  sectorAngleDeg: number;
}

/** Rectangular image of a linear array: lateral +-halfWidth, depth near..far below the face. */
export interface LinearImageBounds {
  kind: 'linear';
  halfWidthMm: number;
  nearDepthMm: number;
  farDepthMm: number;
}

export type ImageBounds = UltrasoundSectorBounds | LinearImageBounds;

function isLinear(bounds: ImageBounds): bounds is LinearImageBounds {
  return bounds.kind === 'linear';
}

export const ULTRASOUND_SECTOR: Readonly<UltrasoundSectorBounds & { sliceThicknessMm: number }> = {
  nearRadiusMm: 10,
  farRadiusMm: 105,
  sectorAngleDeg: 75,
  sliceThicknessMm: 1.5
};

export interface SphereSlabIntersection {
  visible: boolean;
  effectiveOffsetMm: number;
  crossSectionRadiusMm: number;
}

/** Largest sphere cross-section contained by a slab of the given thickness. */
export function getSphereSlabIntersection(
  radiusMm: number,
  planeOffsetMm: number,
  sliceThicknessMm: number
): SphereSlabIntersection {
  if (
    !Number.isFinite(radiusMm) ||
    !Number.isFinite(planeOffsetMm) ||
    !Number.isFinite(sliceThicknessMm) ||
    radiusMm < 0 ||
    sliceThicknessMm < 0
  ) {
    return { visible: false, effectiveOffsetMm: Infinity, crossSectionRadiusMm: 0 };
  }

  const effectiveOffsetMm = Math.max(0, Math.abs(planeOffsetMm) - sliceThicknessMm * 0.5);
  const visible = effectiveOffsetMm <= radiusMm;
  return {
    visible,
    effectiveOffsetMm,
    crossSectionRadiusMm: visible
      ? Math.sqrt(Math.max(0, radiusMm * radiusMm - effectiveOffsetMm * effectiveOffsetMm))
      : 0
  };
}

export interface SectorClosestPoint {
  lateralMm: number;
  depthMm: number;
  distanceMm: number;
}

/**
 * Closest point inside the image: an annular sector for convex/phased arrays, a
 * rectangle for a linear array.
 */
export function closestPointInUltrasoundSector(
  lateralMm: number,
  depthMm: number,
  bounds: ImageBounds = ULTRASOUND_SECTOR
): SectorClosestPoint {
  if (isLinear(bounds)) {
    const lateral = THREE.MathUtils.clamp(lateralMm, -bounds.halfWidthMm, bounds.halfWidthMm);
    const depth = THREE.MathUtils.clamp(depthMm, bounds.nearDepthMm, bounds.farDepthMm);
    return { lateralMm: lateral, depthMm: depth, distanceMm: Math.hypot(lateralMm - lateral, depthMm - depth) };
  }
  const halfAngle = THREE.MathUtils.degToRad(bounds.sectorAngleDeg * 0.5);
  const targetAngle = Math.atan2(lateralMm, depthMm);
  const angle = THREE.MathUtils.clamp(targetAngle, -halfAngle, halfAngle);
  const radialProjection = lateralMm * Math.sin(angle) + depthMm * Math.cos(angle);
  const radius = THREE.MathUtils.clamp(radialProjection, bounds.nearRadiusMm, bounds.farRadiusMm);
  const closestLateral = radius * Math.sin(angle);
  const closestDepth = radius * Math.cos(angle);

  return {
    lateralMm: closestLateral,
    depthMm: closestDepth,
    distanceMm: Math.hypot(lateralMm - closestLateral, depthMm - closestDepth)
  };
}

export function isPointInUltrasoundSector(
  lateralMm: number,
  depthMm: number,
  bounds: ImageBounds = ULTRASOUND_SECTOR,
  toleranceMm: number = 1e-8
): boolean {
  if (isLinear(bounds)) {
    return Math.abs(lateralMm) <= bounds.halfWidthMm + toleranceMm &&
      depthMm >= bounds.nearDepthMm - toleranceMm &&
      depthMm <= bounds.farDepthMm + toleranceMm;
  }
  const radius = Math.hypot(lateralMm, depthMm);
  const angle = Math.atan2(lateralMm, depthMm);
  const halfAngle = THREE.MathUtils.degToRad(bounds.sectorAngleDeg * 0.5);
  return (
    radius >= bounds.nearRadiusMm - toleranceMm &&
    radius <= bounds.farRadiusMm + toleranceMm &&
    Math.abs(angle) <= halfAngle + 1e-8
  );
}

export interface ArrayCouplingMetrics {
  hasCoupling: boolean;
  coupledFraction: number;
  maxGapMm: number;
  maxDivergenceDeg: number;
  isOverhang: boolean;
  stationGapsMm: number[];
}

/**
 * Evaluate acoustic contact across a rigid linear transducer face against liver geometry.
 * Checks overhang (station fails to enter liver within 14 mm), standoff fluid gap,
 * and angular divergence between array face normal and local liver surface normal.
 */
export function evaluateArrayAcousticCoupling(
  arrayCenter: THREE.Vector3,
  arrayAxis: THREE.Vector3,
  beamDir: THREE.Vector3,
  arrayWidthMm: number,
  isInsideLiverFn: (p: THREE.Vector3) => boolean,
  liverNormalFn: (p: THREE.Vector3) => THREE.Vector3,
  maxGapMm = 3.5,
  maxDivergenceDeg = 42.0,
  sampleCount = 21
): ArrayCouplingMetrics {
  const halfWidth = arrayWidthMm * 0.5;
  const axis = arrayAxis.clone().normalize();
  const beam = beamDir.clone().normalize();
  const arrayNormal = beam.clone().negate();
  const stationGapsMm: number[] = [];
  let maxGap = 0;
  let maxDiv = 0;
  let isOverhang = false;
  let coupledCount = 0;
  const maxSearchDist = 14.0;

  for (let s = 0; s < sampleCount; s++) {
    const frac = sampleCount === 1 ? 0 : -1 + (2 * s) / (sampleCount - 1);
    const pStation = arrayCenter.clone().addScaledVector(axis, frac * halfWidth);

    let gap = maxSearchDist;
    let entered = false;
    let surfPoint = pStation;
    const steps = 16;

    if (isInsideLiverFn(pStation)) {
      gap = 0;
      entered = true;
      surfPoint = pStation;
    } else {
      for (let i = 1; i <= steps; i++) {
        const t = (i / steps) * maxSearchDist;
        const testP = pStation.clone().addScaledVector(beam, t);
        if (isInsideLiverFn(testP)) {
          let tLow = ((i - 1) / steps) * maxSearchDist;
          let tHigh = t;
          for (let b = 0; b < 6; b++) {
            const tMid = (tLow + tHigh) * 0.5;
            if (isInsideLiverFn(pStation.clone().addScaledVector(beam, tMid))) {
              tHigh = tMid;
            } else {
              tLow = tMid;
            }
          }
          gap = tHigh;
          surfPoint = pStation.clone().addScaledVector(beam, gap);
          entered = true;
          break;
        }
      }
    }

    stationGapsMm.push(gap);
    if (!entered) {
      isOverhang = true;
      maxGap = Math.max(maxGap, maxSearchDist);
    } else {
      maxGap = Math.max(maxGap, gap);
      const nSurf = liverNormalFn(surfPoint);
      const divDeg = THREE.MathUtils.radToDeg(arrayNormal.angleTo(nSurf));
      maxDiv = Math.max(maxDiv, divDeg);
      if (gap <= maxGapMm && divDeg <= maxDivergenceDeg) coupledCount++;
    }
  }

  const coupledFraction = coupledCount / Math.max(1, sampleCount);
  const hasCoupling = !isOverhang && maxGap <= maxGapMm && maxDiv <= maxDivergenceDeg;
  return {
    hasCoupling,
    coupledFraction,
    maxGapMm: maxGap,
    maxDivergenceDeg: maxDiv,
    isOverhang,
    stationGapsMm
  };
}

export interface VesselPlaneIntersection {
  name: string;
  type: 'ivc' | 'portal_vein' | 'hepatic_vein';
  kind: 'ellipse' | 'ribbon';
  centerU: number;
  centerV: number;
  semiMajorMm: number;
  semiMinorMm: number;
  rotationRad: number;
  u1?: number;
  v1?: number;
  u2?: number;
  v2?: number;
  /** Signed cosine of flow velocity toward the transducer (-beam); + = red, - = blue. */
  dopplerCosine: number;
}

/**
 * Intersect finite cylindrical vessel segments with a linear LUS image slab.
 * Supports oblique/transverse elliptical cuts and near-coplanar longitudinal ribbons.
 */
export function intersectVesselsWithPlane(
  origin: THREE.Vector3,
  xAxis: THREE.Vector3,
  yAxis: THREE.Vector3,
  normal: THREE.Vector3,
  sliceThicknessMm: number,
  bounds: LinearImageBounds,
  vessels: VesselSegment[]
): VesselPlaneIntersection[] {
  const results: VesselPlaneIntersection[] = [];
  const halfSlab = sliceThicknessMm * 0.5;
  const x = xAxis.clone().normalize();
  const y = yAxis.clone().normalize();
  const n = normal.clone().normalize();

  for (const v of vessels) {
    const segVec = v.end.clone().sub(v.start);
    const segLen = segVec.length();
    if (segLen < 1e-6) continue;
    const segDir = segVec.clone().divideScalar(segLen);

    // Physiological flow vector: PV hepatopetal (start->end), HV toward IVC (end->start), IVC cranial (start->end)
    const flowDir = v.type === 'hepatic_vein' ? segDir.clone().negate() : segDir.clone();
    const dopplerCosine = THREE.MathUtils.clamp(flowDir.dot(y.clone().negate()), -1, 1);

    const wStart = v.start.clone().sub(origin).dot(n);
    const wEnd = v.end.clone().sub(origin).dot(n);
    const dw = wEnd - wStart;

    let tHit = 0.5;
    if (Math.abs(dw) > 1e-5) {
      tHit = -wStart / dw;
      if (tHit < 0 || tHit > 1) {
        const clampedT = THREE.MathUtils.clamp(tHit, 0, 1);
        const minPlaneDist = Math.abs(wStart + dw * clampedT);
        if (minPlaneDist > v.radius + halfSlab) continue;
        tHit = clampedT;
      }
    } else {
      if (Math.abs(wStart) > v.radius + halfSlab) continue;
    }

    const ptHit = v.start.clone().lerp(v.end, tHit);
    const distPlane = Math.abs(ptHit.clone().sub(origin).dot(n));
    const effectivePlaneDist = Math.max(0, distPlane - halfSlab);
    if (effectivePlaneDist > v.radius) continue;
    const rEff = Math.sqrt(Math.max(0, v.radius * v.radius - effectivePlaneDist * effectivePlaneDist));
    if (rEff < 0.4) continue;

    const relHit = ptHit.clone().sub(origin);
    const centerU = relHit.dot(x);
    const centerV = relHit.dot(y);
    if (
      Math.abs(centerU) > bounds.halfWidthMm + v.radius * 2 ||
      centerV < bounds.nearDepthMm - v.radius * 2 ||
      centerV > bounds.farDepthMm + v.radius * 2
    ) {
      continue;
    }

    const sinAlpha = Math.abs(segDir.dot(n));
    const dirU = segDir.dot(x);
    const dirV = segDir.dot(y);
    const rotationRad = Math.atan2(dirV, dirU);

    if (sinAlpha <= 0.22) {
      // Longitudinal cut: find parameter range where segment stays within r + halfSlab of plane
      const reach = v.radius + halfSlab;
      const tMin = Math.abs(dw) < 1e-6 ? 0 : THREE.MathUtils.clamp(Math.min((-reach - wStart) / dw, (reach - wStart) / dw), 0, 1);
      const tMax = Math.abs(dw) < 1e-6 ? 1 : THREE.MathUtils.clamp(Math.max((-reach - wStart) / dw, (reach - wStart) / dw), 0, 1);
      const p1 = v.start.clone().lerp(v.end, tMin).sub(origin);
      const p2 = v.start.clone().lerp(v.end, tMax).sub(origin);
      results.push({
        name: v.name,
        type: v.type,
        kind: 'ribbon',
        centerU,
        centerV,
        semiMajorMm: Math.max(rEff, p1.distanceTo(p2) * 0.5),
        semiMinorMm: rEff,
        rotationRad,
        u1: p1.dot(x),
        v1: p1.dot(y),
        u2: p2.dot(x),
        v2: p2.dot(y),
        dopplerCosine
      });
    } else {
      const semiMajor = Math.min(rEff / sinAlpha, segLen * 0.5 + rEff);
      results.push({
        name: v.name,
        type: v.type,
        kind: 'ellipse',
        centerU,
        centerV,
        semiMajorMm: semiMajor,
        semiMinorMm: rEff,
        rotationRad,
        dopplerCosine
      });
    }
  }
  return results;
}

export interface EllipsoidPlaneIntersection {
  visible: boolean;
  centerU: number;
  centerV: number;
  semiMajorMm: number;
  semiMinorMm: number;
  rotationRad: number;
}

/**
 * Exact 2D cross-section of a 3D ablation ellipsoid intersected with a linear ultrasound slab.
 */
export function intersectEllipsoidWithPlane(
  ellipsoid: AblationEllipsoid,
  origin: THREE.Vector3,
  xAxis: THREE.Vector3,
  yAxis: THREE.Vector3,
  normal: THREE.Vector3,
  sliceThicknessMm: number
): EllipsoidPlaneIntersection {
  const hidden: EllipsoidPlaneIntersection = {
    visible: false,
    centerU: 0,
    centerV: 0,
    semiMajorMm: 0,
    semiMinorMm: 0,
    rotationRad: 0
  };
  const x = xAxis.clone().normalize();
  const y = yAxis.clone().normalize();
  const n = normal.clone().normalize();
  const slabHalf = Math.max(0, sliceThicknessMm * 0.5);
  const wOptimal = THREE.MathUtils.clamp(ellipsoid.center.clone().sub(origin).dot(n), -slabHalf, slabHalf);
  const r = origin.clone().addScaledVector(n, wOptimal).sub(ellipsoid.center);

  // Build M * v helper for ellipsoid metric M = sum (1/rk^2) ek ek^T
  const applyM = (v: THREE.Vector3): THREE.Vector3 => {
    const out = new THREE.Vector3();
    const pairs: Array<[THREE.Vector3, number]> = [
      [ellipsoid.axisX, ellipsoid.radiusX],
      [ellipsoid.axisY, ellipsoid.radiusY],
      [ellipsoid.axisZ, ellipsoid.radiusZ]
    ];
    for (const [ek, rk] of pairs) {
      const c = v.dot(ek) / (rk * rk);
      out.addScaledVector(ek, c);
    }
    return out;
  };

  const Mx = applyM(x);
  const My = applyM(y);
  const Mr = applyM(r);

  const a11 = x.dot(Mx);
  const a12 = x.dot(My);
  const a22 = y.dot(My);
  const b1 = x.dot(Mr);
  const b2 = y.dot(Mr);
  const c = r.dot(Mr);

  const det = a11 * a22 - a12 * a12;
  if (det <= 1e-12) return hidden;

  // q0 = -A^{-1} b
  const centerU = -(a22 * b1 - a12 * b2) / det;
  const centerV = -(-a12 * b1 + a11 * b2) / det;
  const k = c + b1 * centerU + b2 * centerV;
  const rhs = 1 - k;
  if (rhs <= 1e-6) return hidden;

  const trace = a11 + a22;
  const disc = Math.sqrt(Math.max(0, (a11 - a22) * (a11 - a22) + 4 * a12 * a12));
  const lambda1 = (trace - disc) * 0.5;
  const lambda2 = (trace + disc) * 0.5;
  if (lambda1 <= 1e-12 || lambda2 <= 1e-12) return hidden;

  const semiMajorMm = Math.sqrt(rhs / lambda1);
  const semiMinorMm = Math.sqrt(rhs / lambda2);
  // Eigenvector of smaller eigenvalue lambda1 gives semi-major orientation in (u, v)
  let rotationRad = 0;
  if (Math.abs(a12) > 1e-10) {
    rotationRad = Math.atan2(lambda1 - a11, a12);
  } else {
    rotationRad = a11 <= a22 ? 0 : Math.PI * 0.5;
  }

  return {
    visible: true,
    centerU,
    centerV,
    semiMajorMm,
    semiMinorMm,
    rotationRad
  };
}
