import * as THREE from 'three';
import { CollisionDetector } from './collision';
import { isInsideLiver } from './anatomyShapes';

export interface AblationEllipsoid {
  center: THREE.Vector3;
  axisX: THREE.Vector3;
  axisY: THREE.Vector3;
  axisZ: THREE.Vector3;
  radiusX: number;
  radiusY: number;
  radiusZ: number;
}

function isPointInEllipsoid(point: THREE.Vector3, ellipsoid: AblationEllipsoid): boolean {
  const d = point.clone().sub(ellipsoid.center);
  const ex = d.dot(ellipsoid.axisX) / ellipsoid.radiusX;
  const ey = d.dot(ellipsoid.axisY) / ellipsoid.radiusY;
  const ez = d.dot(ellipsoid.axisZ) / ellipsoid.radiusZ;
  return ex * ex + ey * ey + ez * ez <= 1;
}

/**
 * Estimate the fraction of a spherical target (tumor plus margin) contained in
 * the displayed ablation ellipsoid. This is a geometric visualization metric,
 * not a thermal dose or clinical coverage prediction.
 */
export function estimateEllipsoidTargetOverlap(
  targetCenter: THREE.Vector3,
  targetRadius: number,
  ellipsoid: AblationEllipsoid,
  spacingMm: number = 2
): number {
  if (targetRadius <= 0 || spacingMm <= 0) {
    throw new Error('Target radius and sampling spacing must be positive.');
  }
  if (ellipsoid.radiusX <= 0 || ellipsoid.radiusY <= 0 || ellipsoid.radiusZ <= 0) {
    throw new Error('Ablation ellipsoid radii must be positive.');
  }

  const axes = [ellipsoid.axisX, ellipsoid.axisY, ellipsoid.axisZ];
  const radii = [ellipsoid.radiusX, ellipsoid.radiusY, ellipsoid.radiusZ];
  const centerOffset = new THREE.Vector3().subVectors(targetCenter, ellipsoid.center);
  const normalizedUpperBound = Math.sqrt(
    axes.reduce((sum, axis, index) => {
      const component = Math.abs(centerOffset.dot(axis)) + targetRadius;
      return sum + (component / radii[index]) ** 2;
    }, 0)
  );

  // Conservative sufficient condition: every point in the target sphere lies
  // inside the ellipsoid. This is the only path that reports 100%.
  if (normalizedUpperBound <= 1) return 100;

  const steps = Math.max(1, Math.ceil((2 * targetRadius) / spacingMm));
  const step = (2 * targetRadius) / steps;
  const radiusSq = targetRadius * targetRadius;
  let targetSamples = 0;
  let coveredSamples = 0;

  for (let ix = 0; ix < steps; ix += 1) {
    const x = -targetRadius + (ix + 0.5) * step;
    for (let iy = 0; iy < steps; iy += 1) {
      const y = -targetRadius + (iy + 0.5) * step;
      for (let iz = 0; iz < steps; iz += 1) {
        const z = -targetRadius + (iz + 0.5) * step;
        if (x * x + y * y + z * z > radiusSq) continue;
        targetSamples += 1;

        const sample = centerOffset.clone().add(new THREE.Vector3(x, y, z));
        const ellipsoidX = sample.dot(ellipsoid.axisX) / ellipsoid.radiusX;
        const ellipsoidY = sample.dot(ellipsoid.axisY) / ellipsoid.radiusY;
        const ellipsoidZ = sample.dot(ellipsoid.axisZ) / ellipsoid.radiusZ;
        if (ellipsoidX * ellipsoidX + ellipsoidY * ellipsoidY + ellipsoidZ * ellipsoidZ <= 1) {
          coveredSamples += 1;
        }
      }
    }
  }

  if (targetSamples === 0) return 0;
  const estimatedPercent = Math.round((coveredSamples / targetSamples) * 100);
  return estimatedPercent === 100 ? 99 : estimatedPercent;
}

/**
 * Estimate target-plus-margin coverage across a composite union of ablation zones
 * (e.g. primary distal zone + pull-back proximal zone along the needle tract).
 * Also computes uncovered target centroid direction for geometric guidance.
 */
export function estimateCompositeTargetOverlap(
  targetCenter: THREE.Vector3,
  targetRadius: number,
  ellipsoids: AblationEllipsoid[],
  spacingMm: number = 2
): { coveragePercent: number; uncoveredVector: THREE.Vector3 | null } {
  if (!ellipsoids.length) return { coveragePercent: 0, uncoveredVector: new THREE.Vector3(0, 0, 0) };
  if (ellipsoids.length === 1) {
    const single = estimateEllipsoidTargetOverlap(targetCenter, targetRadius, ellipsoids[0], spacingMm);
    if (single === 100) return { coveragePercent: 100, uncoveredVector: null };
  }

  const steps = Math.max(1, Math.ceil((2 * targetRadius) / spacingMm));
  const step = (2 * targetRadius) / steps;
  const radiusSq = targetRadius * targetRadius;
  let targetSamples = 0;
  let coveredSamples = 0;
  const uncoveredSum = new THREE.Vector3();
  let uncoveredCount = 0;

  for (let ix = 0; ix < steps; ix++) {
    const x = -targetRadius + (ix + 0.5) * step;
    for (let iy = 0; iy < steps; iy++) {
      const y = -targetRadius + (iy + 0.5) * step;
      for (let iz = 0; iz < steps; iz++) {
        const z = -targetRadius + (iz + 0.5) * step;
        if (x * x + y * y + z * z > radiusSq) continue;
        targetSamples++;
        const worldPt = new THREE.Vector3(
          targetCenter.x + x,
          targetCenter.y + y,
          targetCenter.z + z
        );
        if (ellipsoids.some(e => isPointInEllipsoid(worldPt, e))) {
          coveredSamples++;
        } else {
          uncoveredSum.add(new THREE.Vector3(x, y, z));
          uncoveredCount++;
        }
      }
    }
  }

  if (targetSamples === 0) return { coveragePercent: 0, uncoveredVector: null };
  const pct = Math.round((coveredSamples / targetSamples) * 100);
  const coveragePercent = coveredSamples < targetSamples && pct === 100 ? 99 : pct;
  const uncoveredVector = uncoveredCount > 0 ? uncoveredSum.divideScalar(uncoveredCount) : null;
  return { coveragePercent, uncoveredVector };
}

export interface AblationSafetyAssessment {
  coveragePercent: number;
  heatSinkStatus: 'encroached' | 'close' | 'clear';
  minVesselGapMm: number;
  closestVesselName: string;
  protrudesCapsule: boolean;
  capsularOverhangPercent: number;
  surfaceFootprintPoints: THREE.Vector3[];
  uncoveredDirectionLabel: string;
}

function formatUncoveredDirection(offset: THREE.Vector3 | null): string {
  if (!offset || offset.lengthSq() < 0.25) return '完整覆蓋';
  const tags: string[] = [];
  if (Math.abs(offset.x) > 1.5) tags.push(offset.x > 0 ? '左側 (+X)' : '右側 (-X)');
  if (Math.abs(offset.y) > 1.5) tags.push(offset.y > 0 ? '頭側 (+Y)' : '尾側 (-Y)');
  if (Math.abs(offset.z) > 1.5) tags.push(offset.z > 0 ? '前側淺層 (+Z)' : '背側深部 (-Z)');
  return tags.length ? `未覆蓋偏 ${tags.slice(0, 2).join('・')}` : '邊緣尚有微小殘區';
}

/**
 * Geometric safety estimate for the 3D thermal ablation zone(s):
 * 1) Vessel heat-sink / thermal encroachment distance from the ellipsoid surfaces.
 * 2) Liver capsule protrusion and laparoscopic subcapsular blanching footprint.
 * 3) Composite target+margin coverage & uncovered margin direction hint.
 */
export function evaluateAblationSafety(
  ellipsoids: AblationEllipsoid[],
  targetCenter: THREE.Vector3,
  targetRadius: number
): AblationSafetyAssessment {
  const { coveragePercent, uncoveredVector } = estimateCompositeTargetOverlap(
    targetCenter,
    targetRadius,
    ellipsoids
  );

  let minVesselGapMm = Infinity;
  let closestVesselName = 'None';
  let totalSurfaceSamples = 0;
  let outsideLiverSamples = 0;
  const surfaceFootprintPoints: THREE.Vector3[] = [];

  // Golden-angle Fibonacci distribution over ellipsoid surface (96 samples per zone)
  const sampleCount = 96;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  for (const e of ellipsoids) {
    for (let i = 0; i < sampleCount; i++) {
      const t = (i + 0.5) / sampleCount;
      const yLocal = 1 - 2 * t;
      const rRing = Math.sqrt(Math.max(0, 1 - yLocal * yLocal));
      const theta = goldenAngle * i;
      const xLocal = Math.cos(theta) * rRing;
      const zLocal = Math.sin(theta) * rRing;

      const worldPt = e.center.clone()
        .addScaledVector(e.axisX, xLocal * e.radiusX)
        .addScaledVector(e.axisY, yLocal * e.radiusY)
        .addScaledVector(e.axisZ, zLocal * e.radiusZ);

      totalSurfaceSamples++;
      const inside = isInsideLiver(worldPt, 0);
      if (!inside) {
        outsideLiverSamples++;
      } else if (!isInsideLiver(worldPt, 3.0)) {
        // Subcapsular thermal blanching band visible from laparoscopic camera
        surfaceFootprintPoints.push(worldPt);
      }

      // Query surface-to-vessel clearance using zero extra radius around this ellipsoid boundary point
      const clearance = CollisionDetector.checkCollision(worldPt, worldPt, undefined, 0);
      if (clearance.minDistance < minVesselGapMm) {
        minVesselGapMm = clearance.minDistance;
        closestVesselName = clearance.closestVesselName;
      }
    }
  }

  // Also check each ellipsoid center in case a large vessel passes straight through the interior
  for (const e of ellipsoids) {
    const centerClr = CollisionDetector.checkCollision(e.center, e.center, undefined, 0);
    if (centerClr.minDistance <= Math.min(e.radiusX, e.radiusY, e.radiusZ)) {
      minVesselGapMm = 0;
      closestVesselName = centerClr.closestVesselName;
    }
  }

  const heatSinkStatus: AblationSafetyAssessment['heatSinkStatus'] =
    minVesselGapMm <= 0.5 ? 'encroached' : minVesselGapMm <= 3.5 ? 'close' : 'clear';
  const capsularOverhangPercent = totalSurfaceSamples > 0
    ? Math.round((outsideLiverSamples / totalSurfaceSamples) * 100)
    : 0;

  return {
    coveragePercent,
    heatSinkStatus,
    minVesselGapMm: Number((Number.isFinite(minVesselGapMm) ? minVesselGapMm : 99.9).toFixed(1)),
    closestVesselName,
    protrudesCapsule: capsularOverhangPercent > 2,
    capsularOverhangPercent,
    surfaceFootprintPoints,
    uncoveredDirectionLabel: formatUncoveredDirection(uncoveredVector)
  };
}
