import * as THREE from 'three';
import { LUS_PROBE } from '../config/probe';
import { forwardProbe } from '../math/sideViewProbe';
import {
  LESION_PRESETS,
  TROCAR_PRESETS,
  isProbePort,
  PROBE_PORT_IDS,
  getSuggestedPortSelection,
  selectNeedleEntry,
  selectProbePort
} from '../config/presets';
import { AlignmentEngine } from '../math/alignmentEngine';
import { CollisionDetector } from '../math/collision';
import {
  estimateCompositeTargetOverlap,
  estimateEllipsoidTargetOverlap,
  evaluateAblationSafety
} from '../math/coverage';
import { FulcrumKinematics } from '../math/kinematics';
import {
  ANTERIOR_VIEW,
  SURGEON_VIEW,
  dicomLpsToScene,
  sceneToDicomLps
} from '../math/patientCoordinates';
import { WedgeOptimizer } from '../math/wedgeOptimizer';
import {
  evaluateArrayAcousticCoupling,
  getSphereSlabIntersection,
  intersectEllipsoidWithPlane,
  intersectVesselsWithPlane,
  isPointInUltrasoundSector,
  ULTRASOUND_SECTOR
} from '../math/ultrasoundGeometry';
import { isInsideLiver, liverNormal } from '../math/anatomyShapes';
import { AnatomyBuilder } from '../scene/AnatomyBuilder';
import { InstrumentBuilder } from '../scene/Instruments';
import { containsSphereWithinIllustrativeLobe } from '../scene/LiverLobeBuilder';
import { getAnteriorSkinSurfaceNormal, getAnteriorSkinSurfacePoint } from '../math/skinSurface';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertNear(actual: number, expected: number, tolerance: number, message: string) {
  assert(Math.abs(actual - expected) <= tolerance, `${message}: expected ${expected}, got ${actual}`);
}

function assertVectorNear(
  actual: THREE.Vector3,
  expected: THREE.Vector3,
  tolerance: number,
  message: string
) {
  assert(actual.distanceTo(expected) <= tolerance, `${message}: error ${actual.distanceTo(expected)} mm`);
}

function getClosedMeshVolume(mesh: THREE.Mesh): number {
  const geometry = mesh.geometry;
  const position = geometry.getAttribute('position');
  const index = geometry.index;
  const vertexCount = index?.count ?? position.count;
  mesh.updateMatrixWorld(true);

  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let signedVolume = 0;

  for (let i = 0; i < vertexCount; i += 3) {
    const indexA = index ? index.getX(i) : i;
    const indexB = index ? index.getX(i + 1) : i + 1;
    const indexC = index ? index.getX(i + 2) : i + 2;
    a.fromBufferAttribute(position, indexA).applyMatrix4(mesh.matrixWorld);
    b.fromBufferAttribute(position, indexB).applyMatrix4(mesh.matrixWorld);
    c.fromBufferAttribute(position, indexC).applyMatrix4(mesh.matrixWorld);
    signedVolume += a.dot(cross.crossVectors(b, c)) / 6;
  }

  return Math.abs(signedVolume);
}

function runTests() {
  console.log('=== LUS-Ablation geometry verification ===');

  const dicomLpsPoint = new THREE.Vector3(-40, 25, 120);
  const scenePoint = dicomLpsToScene(dicomLpsPoint);
  assertVectorNear(scenePoint, new THREE.Vector3(-40, 120, -25), 1e-8, 'DICOM LPS to planner scene frame');
  assert(scenePoint.x < 0, 'DICOM patient-right points must map to negative scene X.');
  assert(scenePoint.y > 0, 'DICOM headward points must map to positive scene Y.');
  assert(scenePoint.z < 0, 'DICOM posterior points must map to negative scene Z.');
  assertVectorNear(sceneToDicomLps(scenePoint), dicomLpsPoint, 1e-8, 'Planner scene / DICOM LPS round-trip');

  const anteriorCamera = new THREE.PerspectiveCamera(45, 1, 1, 1500);
  anteriorCamera.position.set(...ANTERIOR_VIEW.position);
  anteriorCamera.up.set(...ANTERIOR_VIEW.up);
  anteriorCamera.lookAt(new THREE.Vector3(...ANTERIOR_VIEW.target));
  anteriorCamera.updateMatrixWorld(true);
  const rightSideScreenX = new THREE.Vector3(-20, 10, 10).project(anteriorCamera).x;
  const leftSideScreenX = new THREE.Vector3(40, 10, 10).project(anteriorCamera).x;
  assert(rightSideScreenX < 0, 'Patient-right must appear on the left of the anterior view.');
  assert(leftSideScreenX > 0, 'Patient-left must appear on the right of the anterior view.');

  const vessels = CollisionDetector.getVascularTree();
  const rightPortalBranch = vessels.find((vessel) => vessel.name.startsWith('Right Portal'));
  const leftPortalBranch = vessels.find((vessel) => vessel.name.startsWith('Left Portal'));
  assert(rightPortalBranch !== undefined && rightPortalBranch.end.x < 0, 'Right portal branch must lie on patient-right (negative scene X).');
  assert(leftPortalBranch !== undefined && leftPortalBranch.end.x > 0, 'Left portal branch must lie on patient-left (positive scene X).');
  assert(TROCAR_PRESETS.subcostal.pivotPosition.x < 0, 'Right subcostal port must lie on patient-right.');
  assert(TROCAR_PRESETS.itt.pivotPosition.x < 0, 'Right-sided ITT port must lie on patient-right.');

  // Inverse/forward kinematics must round-trip for tilted, vertical, and reversed bases.
  const roundTrips = [
    {
      normal: new THREE.Vector3(-0.5, 0.4, -0.75),
      pitch: 30,
      yaw: -15,
      depth: 100
    },
    {
      normal: new THREE.Vector3(0, 0, -1),
      pitch: -25,
      yaw: 18,
      depth: 80
    },
    {
      normal: new THREE.Vector3(0, 1, 0),
      pitch: 15,
      yaw: -33,
      depth: 25
    }
  ];
  const pivot = new THREE.Vector3(75, -20, 68);
  for (const [index, item] of roundTrips.entries()) {
    const forward = FulcrumKinematics.computeForward(
      pivot,
      item.normal,
      item.pitch,
      item.yaw,
      0,
      item.depth
    );
    const inverse = FulcrumKinematics.solveAimTarget(pivot, item.normal, forward.tip);
    const reconstructed = FulcrumKinematics.computeForward(
      pivot,
      item.normal,
      inverse.pitch,
      inverse.yaw,
      0,
      inverse.insertionDepth
    );
    assertVectorNear(reconstructed.tip, forward.tip, 1e-6, `Kinematics round-trip ${index + 1}`);
    assertVectorNear(reconstructed.direction, forward.direction, 1e-8, `Direction round-trip ${index + 1}`);
  }

  const upwardTarget = new THREE.Vector3(0, 10, 10);
  const upwardAim = FulcrumKinematics.solveAimTarget(
    new THREE.Vector3(),
    new THREE.Vector3(0, 0, 1),
    upwardTarget
  );
  assert(upwardAim.pitch < 0, 'A target above the base axis must yield negative pitch.');
  const upwardForward = FulcrumKinematics.computeForward(
    new THREE.Vector3(),
    new THREE.Vector3(0, 0, 1),
    upwardAim.pitch,
    upwardAim.yaw,
    0,
    upwardAim.insertionDepth
  );
  assertVectorNear(upwardForward.tip, upwardTarget, 1e-6, 'Upward target inverse solution');

  // Rendered needle, probe, scan plane and ablation zone use the same world frame as the math.
  const instruments = InstrumentBuilder.build();
  instruments.updateProbe(forwardProbe(TROCAR_PRESETS.subcostal.pivotPosition, TROCAR_PRESETS.subcostal.defaultDirection, {
    shaftPitchDeg: 12, shaftYawDeg: -8, insertionMm: 110, rollDeg: 11, flexUpDownDeg: 27, flexLeftRightDeg: -18
  }));
  instruments.updateNeedle(
    'trocar',
    'subcostal',
    new THREE.Vector3(),
    85,
    32,
    -12,
    17
  );
  instruments.setAblationPreview(true, 35);

  const needle = instruments.getNeedleSegment();
  const renderedNeedleTip = instruments.needleGroup.localToWorld(new THREE.Vector3(0, 85, 0));
  assertVectorNear(renderedNeedleTip, needle.tip, 1e-6, 'Rendered needle tip / kinematic tip');
  const needleDirection = new THREE.Vector3().subVectors(needle.tip, needle.entry).normalize();

  const plane = instruments.getProbeUSPlaneData();
  instruments.usSliceMesh.updateWorldMatrix(true, false);
  assertVectorNear(
    instruments.usSliceMesh.localToWorld(new THREE.Vector3(0, 0, 0)),
    plane.origin,
    1e-8,
    'Rendered scan-plane origin / array centre'
  );
  assertNear(plane.normal.length(), 1, 1e-8, 'Probe plane normal length');
  assertNear(plane.xAxis.length(), 1, 1e-8, 'Probe lateral axis length');
  assertNear(plane.yAxis.length(), 1, 1e-8, 'Probe depth axis length');
  assertNear(Math.abs(plane.normal.dot(plane.xAxis)), 0, 1e-8, 'Probe normal/lateral orthogonality');
  assertNear(Math.abs(plane.normal.dot(plane.yAxis)), 0, 1e-8, 'Probe normal/depth orthogonality');
  assertNear(Math.abs(plane.xAxis.dot(plane.yAxis)), 0, 1e-8, 'Probe lateral/depth orthogonality');
  assert(plane.kind === 'linear', 'Side-viewing linear array image');
  assertNear(plane.halfWidthMm, LUS_PROBE.image.widthMm / 2, 1e-8, 'Image half-width follows the displayed image width');
  assertNear(plane.farDepthMm, LUS_PROBE.image.farDepthMm, 1e-8, 'Image depth');
  assertNear(plane.sliceThicknessMm, 1.5, 1e-8, 'Ultrasound slice thickness');

  instruments.usSliceMesh.updateWorldMatrix(true, false);
  const localOrigin = instruments.usSliceMesh.localToWorld(new THREE.Vector3());
  const worldScanAxis = (axis: THREE.Vector3) =>
    instruments.usSliceMesh.localToWorld(axis).sub(localOrigin).normalize();
  assertVectorNear(plane.normal, worldScanAxis(new THREE.Vector3(0, -1, 0)), 1e-8, 'World scan-plane normal');
  assertVectorNear(plane.xAxis, worldScanAxis(new THREE.Vector3(1, 0, 0)), 1e-8, 'World scan lateral axis');
  assertVectorNear(plane.yAxis, worldScanAxis(new THREE.Vector3(0, 0, 1)), 1e-8, 'World scan depth axis');

  const ablation = instruments.getAblationEllipsoid();
  assertVectorNear(
    ablation.axisY,
    needleDirection,
    1e-8,
    'Ablation long axis / needle axis'
  );
  assertVectorNear(
    ablation.center,
    needle.tip.clone().addScaledVector(needleDirection, -4),
    1e-6,
    'Ablation center / needle-tip offset'
  );

  // Auto-align requires the fixed entry, actual lesion-plane overlap, and finite fan bounds.
  const planeOrigin = new THREE.Vector3(0, 0, 0);
  const planeNormal = new THREE.Vector3(0, 0, 1);
  const planeX = new THREE.Vector3(1, 0, 0);
  const planeY = new THREE.Vector3(0, 1, 0);
  const feasiblePivot = new THREE.Vector3(10, 20, 0);
  const inPlaneNeedleNormal = new THREE.Vector3(0, 0.7, -0.7).normalize();
  const tumorInFan = new THREE.Vector3(20, 50, 3);
  const lesionRadiusMm = 5;

  const fixedTrocarInfeasible = WedgeOptimizer.autoAlignNeedle(
    pivot,
    new THREE.Vector3(-0.5, 0.4, -0.75),
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    tumorInFan,
    lesionRadiusMm,
    false
  );
  assert(!fixedTrocarInfeasible.feasible, 'Off-plane trocar pivot must report infeasible.');
  assertNear(fixedTrocarInfeasible.residualDistanceMm, 68, 1e-8, 'Off-plane pivot residual');
  assert(fixedTrocarInfeasible.pitch === undefined, 'Infeasible result must not expose angles to apply.');

  const offPlaneTumor = WedgeOptimizer.autoAlignNeedle(
    feasiblePivot,
    new THREE.Vector3(0, 0, -1),
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    new THREE.Vector3(20, 50, 11),
    lesionRadiusMm,
    false
  );
  assert(!offPlaneTumor.feasible, 'A lesion outside its radius from the plane must be rejected.');
  assertNear(offPlaneTumor.residualDistanceMm, 6, 1e-8, 'Off-plane lesion residual');
  assert(
    offPlaneTumor.reason?.includes('no lesion-plane intersection'),
    'Off-plane lesion rejection should state why the target cannot be hit.'
  );

  const outsideFan = WedgeOptimizer.autoAlignNeedle(
    feasiblePivot,
    new THREE.Vector3(0, 0, -1),
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    new THREE.Vector3(0, 112, 0),
    lesionRadiusMm,
    false
  );
  assert(!outsideFan.feasible, 'A lesion beyond the finite fan depth must be rejected.');
  assert(
    outsideFan.reason?.includes('finite ultrasound fan'),
    'Finite-fan rejection should include an actionable reason.'
  );

  const outsideFanAngle = WedgeOptimizer.autoAlignNeedle(
    feasiblePivot,
    new THREE.Vector3(0, 0.7, -0.7).normalize(),
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    new THREE.Vector3(80, 50, 0),
    lesionRadiusMm,
    false
  );
  assert(!outsideFanAngle.feasible, 'A lesion outside the sector angle must be rejected.');
  assert(
    outsideFanAngle.reason?.includes('finite ultrasound fan'),
    'Sector-angle rejection should explain the finite fan boundary.'
  );

  const feasible = WedgeOptimizer.autoAlignNeedle(
    feasiblePivot,
    inPlaneNeedleNormal,
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    tumorInFan,
    lesionRadiusMm,
    false
  );
  assert(feasible.feasible, `On-plane lesion intersection should be feasible: ${feasible.reason ?? ''}`);
  assert(
    feasible.pitch !== undefined && feasible.yaw !== undefined && feasible.depth !== undefined,
    'Feasible solution must contain angles and depth.'
  );
  assert(feasible.targetPoint !== undefined, 'Feasible result must return the actual in-plane target point.');
  assertVectorNear(
    feasible.targetPoint!,
    new THREE.Vector3(20, 50, 0),
    1e-8,
    'Target point must be a valid lesion-plane intersection'
  );
  assertNear(feasible.targetPoint!.distanceTo(tumorInFan), 3, 1e-8, 'Intersection point lies inside lesion radius');
  assert(
    isPointInUltrasoundSector(20, 50, ULTRASOUND_SECTOR),
    'Valid lesion-plane target must lie in the finite ultrasound fan.'
  );

  const aligned = FulcrumKinematics.computeForward(
    feasiblePivot,
    inPlaneNeedleNormal,
    feasible.pitch!,
    feasible.yaw!,
    0,
    feasible.depth!
  );
  const alignment = AlignmentEngine.evaluate(
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    feasiblePivot,
    aligned.tip
  );
  assert(alignment.status === 'IN_PLANE', `Aligned needle status must be IN_PLANE; got ${alignment.status}.`);
  assert(
    aligned.tip.distanceTo(tumorInFan) <= lesionRadiusMm + 1e-6,
    'The needle endpoint must remain inside the actual lesion.'
  );
  assert(
    isPointInUltrasoundSector(aligned.tip.x, aligned.tip.y, ULTRASOUND_SECTOR),
    'The needle endpoint must lie within finite ultrasound fan bounds.'
  );

  // Percutaneous entry points are fixed; an off-plane entry cannot be silently projected.
  const fixedPercutaneousPivot = new THREE.Vector3(10, 20, 1.5);
  const percutaneous = WedgeOptimizer.autoAlignNeedle(
    fixedPercutaneousPivot,
    new THREE.Vector3(0, 0, -1),
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    tumorInFan,
    lesionRadiusMm,
    true
  );
  assert(!percutaneous.feasible, 'An off-plane percutaneous entry must report infeasible.');
  assert(
    percutaneous.reason?.includes('Fixed percutaneous entry') &&
      percutaneous.reason?.includes('not moved'),
    'Percutaneous infeasibility must explain that the fixed entry was preserved.'
  );
  assert(percutaneous.targetPoint === undefined, 'Infeasible fixed-entry result must not provide an aim point.');

  const percutaneousOnPlane = WedgeOptimizer.autoAlignNeedle(
    feasiblePivot,
    inPlaneNeedleNormal,
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    tumorInFan,
    lesionRadiusMm,
    true
  );
  assert(percutaneousOnPlane.feasible, 'An on-plane fixed percutaneous entry can be feasible.');
  assert(
    !('adjustedPivot' in percutaneousOnPlane),
    'Auto-align must not return a moved percutaneous pivot.'
  );

  // The simulated 1.5mm slab draws only its actual sphere intersection.
  const visibleSlice = getSphereSlabIntersection(5, 3, ULTRASOUND_SECTOR.sliceThicknessMm);
  assert(visibleSlice.visible, 'A lesion intersecting the scan slab should be visible.');
  assertNear(visibleSlice.effectiveOffsetMm, 2.25, 1e-8, 'Effective slice offset');
  assertNear(
    visibleSlice.crossSectionRadiusMm,
    Math.sqrt(25 - 2.25 * 2.25),
    1e-8,
    'Slice cross-section radius'
  );
  const outOfSlice = getSphereSlabIntersection(5, 14, ULTRASOUND_SECTOR.sliceThicknessMm);
  assert(!outOfSlice.visible, 'A lesion 14mm off-plane must be hidden by the 1.5mm slab.');
  assertNear(outOfSlice.crossSectionRadiusMm, 0, 1e-8, 'Invisible slice has no displayed radius');

  // Preset port recommendations are independent: S7/S8 uses subcostal probe and ITT needle.
  assert(!isProbePort('umbilical'), 'Umbilical camera port must not be selectable as a LUS probe port.');
  assert(PROBE_PORT_IDS.every(isProbePort), 'Every listed probe port must pass probe-port validation.');

  const s7Ports = getSuggestedPortSelection(LESION_PRESETS.S7_S8);
  assert(s7Ports.probePort === 'subcostal', 'S7/S8 preset should select subcostal probe port.');
  assert(s7Ports.needlePort === 'itt' && s7Ports.needleMode === 'trocar', 'S7/S8 preset should select ITT needle port.');
  const percutaneousPorts = getSuggestedPortSelection({
    ...LESION_PRESETS.S2_S3,
    suggestedNeedlePort: 'percutaneous'
  });
  assert(percutaneousPorts.needleMode === 'percutaneous', 'A percutaneous recommendation should select percutaneous needle mode.');

  const changedProbe = selectProbePort(percutaneousPorts, 'subxiphoid');
  assert(changedProbe.probePort === 'subxiphoid', 'Probe selector should update the probe port.');
  assert(
    changedProbe.needlePort === percutaneousPorts.needlePort &&
      changedProbe.needleMode === percutaneousPorts.needleMode,
    'Changing the probe selector must preserve needle-entry state.'
  );
  const changedNeedle = selectNeedleEntry(changedProbe, 'itt');
  assert(
    changedNeedle.probePort === changedProbe.probePort,
    'Changing the needle-entry selector must preserve the probe port.'
  );
  assert(
    changedNeedle.needlePort === 'itt' && changedNeedle.needleMode === 'trocar',
    'Selecting ITT must independently select trocar mode.'
  );
  const changedToPercutaneous = selectNeedleEntry(changedNeedle, 'percutaneous');
  assert(
    changedToPercutaneous.probePort === 'subxiphoid' &&
      changedToPercutaneous.needleMode === 'percutaneous',
    'Selecting percutaneous must preserve the probe port and set percutaneous mode.'
  );

  const identityAxes = {
    center: new THREE.Vector3(),
    axisX: new THREE.Vector3(1, 0, 0),
    axisY: new THREE.Vector3(0, 1, 0),
    axisZ: new THREE.Vector3(0, 0, 1),
    radiusX: 30,
    radiusY: 35,
    radiusZ: 30
  };
  assert(
    estimateEllipsoidTargetOverlap(new THREE.Vector3(), 10, identityAxes) === 100,
    'Fully contained target sphere should report 100% geometric overlap.'
  );
  const partial = estimateEllipsoidTargetOverlap(
    new THREE.Vector3(),
    10,
    { ...identityAxes, center: new THREE.Vector3(20, 0, 0), radiusX: 20 }
  );
  assert(partial >= 30 && partial <= 70, `Partial ellipsoid overlap should be intermediate; got ${partial}%.`);
  const disjoint = estimateEllipsoidTargetOverlap(
    new THREE.Vector3(),
    10,
    { ...identityAxes, center: new THREE.Vector3(100, 0, 0) }
  );
  assert(disjoint === 0, 'Disjoint target and ellipsoid should report 0% overlap.');

  // Vessel alerts use simulated shaft surface clearance, including the 0.8mm shaft radius.
  const vesselSegment = {
    name: 'Test vessel',
    type: 'ivc' as const,
    start: new THREE.Vector3(0, -20, 0),
    end: new THREE.Vector3(0, 20, 0),
    radius: 5,
    color: 0
  };
  const shaftClearance = CollisionDetector.checkCollision(
    new THREE.Vector3(8, -10, 0),
    new THREE.Vector3(8, 10, 0),
    [vesselSegment]
  );
  assertNear(shaftClearance.minDistance, 2.2, 1e-8, 'Needle shaft radius is subtracted from clearance');
  assert(shaftClearance.hasCollision, 'Less than 5mm shaft surface clearance must trigger a warning.');

  // Preserve collision checks against the built-in vascular tree.
  const vesselCollision = CollisionDetector.checkCollision(
    new THREE.Vector3(-12, -70, -35),
    new THREE.Vector3(-10, 85, -28)
  );
  assert(vesselCollision.hasCollision, 'Needle through the IVC should trigger collision.');
  const safePath = CollisionDetector.checkCollision(
    new THREE.Vector3(60, -20, 40),
    new THREE.Vector3(50, -10, 30)
  );
  // Right-Angle Wedge Puncture Optimizer (Triangle ABC & Point C on US Plane)
  const wedgeSolution = WedgeOptimizer.computeWedgeGeometry(
    planeOrigin,
    planeY,
    planeNormal,
    tumorInFan,
    60
  );
  const wedgeNormalDist = Math.abs(
    new THREE.Vector3().subVectors(wedgeSolution.optimalEntryPoint, planeOrigin).dot(planeNormal)
  );
  assertNear(wedgeNormalDist, 0, 1e-6, 'Wedge optimal entry point C must lie strictly on the ultrasound scan plane');
  assert(wedgeSolution.punctureDepth > 0, 'Wedge puncture depth must be positive');
  assert(wedgeSolution.guideLinePoints.length === 2, 'Wedge solution must include guide line endpoints');

  const wedgeAutoAlign = WedgeOptimizer.autoAlignNeedle(
    wedgeSolution.optimalEntryPoint,
    wedgeSolution.trajectoryDir,
    planeOrigin,
    planeNormal,
    planeX,
    planeY,
    tumorInFan,
    lesionRadiusMm,
    true
  );
  assert(wedgeAutoAlign.feasible, 'Wedge optimal entry point C must be feasible for in-plane auto-alignment');
  assertNear(wedgeAutoAlign.residualDistanceMm, 0, 1e-6, 'Wedge in-plane auto-alignment distance residual must be zero');
  assertNear(wedgeAutoAlign.residualAngleDeg, 0, 1e-6, 'Wedge in-plane auto-alignment angle residual must be zero');

  // Compare rendered ellipsoid meshes, not hard-coded radii. Their 70:30 standalone
  // mesh-volume ratio is a shape cue only because the translucent lobes overlap.
  const anatomy = AnatomyBuilder.build();
  const rightLobeMesh = anatomy.liverGroup.getObjectByName('IllustrativeRightLobe');
  const leftLobeMesh = anatomy.liverGroup.getObjectByName('IllustrativeLeftLobe');
  const rightSideLabel = anatomy.landmarks.getObjectByName('PatientRightLabel');
  const leftSideLabel = anatomy.landmarks.getObjectByName('PatientLeftLabel');
  assert(rightLobeMesh instanceof THREE.Mesh, 'Illustrative right lobe mesh must exist.');
  assert(leftLobeMesh instanceof THREE.Mesh, 'Illustrative left lobe mesh must exist.');
  assert(rightSideLabel instanceof THREE.Group, 'Patient-right marker must exist.');
  assert(leftSideLabel instanceof THREE.Group, 'Patient-left marker must exist.');
  anatomy.group.updateMatrixWorld(true);

  const rightBounds = new THREE.Box3().setFromObject(rightLobeMesh);
  const leftBounds = new THREE.Box3().setFromObject(leftLobeMesh);
  assertNear(
    rightBounds.max.x,
    leftBounds.min.x,
    1e-4,
    'Illustrative lobes must share one non-overlapping midline boundary'
  );
  assert(rightBounds.min.x < rightBounds.max.x, 'Right lobe must have nonzero width.');
  assert(leftBounds.min.x < leftBounds.max.x, 'Left lobe must have nonzero width.');

  assert(rightLobeMesh.position.x < 0, 'Illustrative right lobe must be on negative scene X.');
  assert(leftLobeMesh.position.x > 0, 'Illustrative left lobe must be on positive scene X.');
  assert(rightSideLabel.position.x < 0, 'R marker must be on the patient-right side.');
  assert(leftSideLabel.position.x > 0, 'L marker must be on the patient-left side.');

  const volRightMesh = getClosedMeshVolume(rightLobeMesh);
  const volLeftMesh = getClosedMeshVolume(leftLobeMesh);
  const rightMeshRatio = volRightMesh / (volRightMesh + volLeftMesh);
  const leftMeshRatio = volLeftMesh / (volRightMesh + volLeftMesh);
  assert(rightMeshRatio >= 0.69 && rightMeshRatio <= 0.71, `Standalone right-lobe mesh volume should be ~70% of the combined lobe meshes (got ${(rightMeshRatio * 100).toFixed(1)}%)`);
  assert(leftMeshRatio >= 0.29 && leftMeshRatio <= 0.31, `Standalone left-lobe mesh volume should be ~30% of the combined lobe meshes (got ${(leftMeshRatio * 100).toFixed(1)}%)`);

  const lobeForPreset: Record<string, THREE.Mesh> = {
    S2_S3: leftLobeMesh,
    S5_S6: rightLobeMesh,
    S7_S8: rightLobeMesh
  };
  assert(Object.keys(lobeForPreset).length === Object.keys(LESION_PRESETS).length, 'Every lesion preset must have an explicit illustrative lobe mapping.');
  for (const [presetId, preset] of Object.entries(LESION_PRESETS)) {
    const lobe = lobeForPreset[presetId];
    assert(lobe instanceof THREE.Mesh, `${presetId} must map to an illustrative lobe mesh.`);
    assert(
      containsSphereWithinIllustrativeLobe(lobe, preset.tumorPosition, preset.tumorDiameter * 0.5),
      `${presetId} full tumor sphere must fit within its illustrative lobe.`
    );
  }
  assert(
    !containsSphereWithinIllustrativeLobe(rightLobeMesh, new THREE.Vector3(14, 25, -10), 10),
    'A tumor sphere crossing the shared lobe interface must be rejected.'
  );
  assert(
    containsSphereWithinIllustrativeLobe(rightLobeMesh, new THREE.Vector3(0, 25, -10), 10),
    'A tumor sphere fully inside the right illustrative lobe must be accepted.'
  );

  const scaledRightLobe = rightLobeMesh.clone();
  scaledRightLobe.scale.set(2, 1, 1);
  scaledRightLobe.updateMatrixWorld(true);
  const rightMetadata = scaledRightLobe.userData.illustrativeLobe as { extentX: number };
  const nearInterfaceCenter = new THREE.Vector3(rightMetadata.extentX * 0.5 - 1, 0, 0)
    .applyMatrix4(scaledRightLobe.matrixWorld);
  assert(
    !containsSphereWithinIllustrativeLobe(scaledRightLobe, nearInterfaceCenter, 3),
    'Containment must include the inverse world transform when the lobe is scaled.'
  );

  const surgeonCamera = new THREE.PerspectiveCamera(45, 1, 1, 1500);
  surgeonCamera.position.set(...SURGEON_VIEW.position);
  surgeonCamera.up.set(...SURGEON_VIEW.up);
  surgeonCamera.lookAt(...SURGEON_VIEW.target);
  surgeonCamera.updateMatrixWorld(true);
  const rightCenter = rightBounds.getCenter(new THREE.Vector3()).project(surgeonCamera);
  const leftCenter = leftBounds.getCenter(new THREE.Vector3()).project(surgeonCamera);
  assert(rightCenter.x < 0, 'In the operating view, patient-right must project to screen-left.');
  assert(leftCenter.x > 0, 'In the operating view, patient-left must project to screen-right.');

  // 12. Laparoscopic Camera View Orientation Verification
  // In laparoscopic surgery, looking from the umbilicus towards the cranial liver field with
  // anterior abdominal wall oriented UP (+Z), patient-left (Left Liver S2/S3) MUST appear on
  // the right of the screen (NDC x > 0), and patient-right (Right Liver S5-S8) MUST appear on
  // the left of the screen (NDC x < 0).
  const lapCamera = new THREE.PerspectiveCamera(70, 320 / 208, 1, 600);
  const umbilical = TROCAR_PRESETS['umbilical'];
  lapCamera.position.copy(umbilical.pivotPosition).add(new THREE.Vector3(0, 8, -8));
  lapCamera.up.set(0, 0, 1);
  lapCamera.lookAt(new THREE.Vector3(15, 20, 0));
  lapCamera.updateMatrixWorld(true);
  lapCamera.updateProjectionMatrix();

  const leftLobeNDC = leftBounds.getCenter(new THREE.Vector3()).project(lapCamera);
  const rightLobeNDC = rightBounds.getCenter(new THREE.Vector3()).project(lapCamera);
  assert(
    leftLobeNDC.x > 0,
    `Laparoscopic camera: Left Liver must appear on the RIGHT side of the screen (NDC x > 0, got ${leftLobeNDC.x.toFixed(3)})`
  );
  assert(
    rightLobeNDC.x < 0,
    `Laparoscopic camera: Right Liver must appear on the LEFT side of the screen (NDC x < 0, got ${rightLobeNDC.x.toFixed(3)})`
  );
  assert(
    rightLobeNDC.x < leftLobeNDC.x,
    `Laparoscopic camera: Right liver (${rightLobeNDC.x.toFixed(3)}) must be strictly to the left of left liver (${leftLobeNDC.x.toFixed(3)}) on screen`
  );

  // 13. Epidermal Skin Layer & Opacity Control Verification
  assert(anatomy.skinDome instanceof THREE.Mesh, 'Realistic epidermal skin mesh must exist in anatomy.');
  assert(anatomy.skinIncisionMarkers instanceof THREE.Group, 'Skin incision markers group must exist.');
  assert(anatomy.skinIncisionMarkers.children.length >= 5, 'Must have at least 5 skin incision markers (trocars + needle).');

  const skinMat = anatomy.skinDome.material as THREE.MeshPhysicalMaterial;
  anatomy.setSkinOpacity(0.25);
  assertNear(skinMat.opacity, 0.25, 1e-6, 'Translucent mode skin opacity must be 0.25');
  assert(!skinMat.depthWrite, 'Translucent skin must not write depth');

  anatomy.setSkinOpacity(0.88);
  assertNear(skinMat.opacity, 0.88, 1e-6, 'Opaque mode skin opacity must be 0.88');
  assert(skinMat.depthWrite, 'Opaque skin must write depth');

  for (const marker of anatomy.skinIncisionMarkers.children) {
    // Markers sit 1 mm out along the skin normal. Stepping back along that normal
    // must land on the surface; re-sampling the surface at the marker's own x, y
    // does not, because the normal offset also moves x and y.
    const normal = new THREE.Vector3(0, 0, 1).applyQuaternion(marker.quaternion);
    const footPoint = marker.position.clone().addScaledVector(normal, -1);
    const expectedSkinPoint = getAnteriorSkinSurfacePoint(footPoint.x, footPoint.y);
    assert(expectedSkinPoint, `${marker.name} must fall on the anterior skin surface.`);
    assertVectorNear(
      footPoint,
      expectedSkinPoint,
      1e-6,
      `${marker.name} must be projected onto the shared skin surface`
    );
  }

  const testPos = new THREE.Vector3(-45, 10, 72);
  anatomy.updatePercutaneousIncision(testPos);
  const percutaneousMarker = anatomy.skinIncisionMarkers.getObjectByName('PercutaneousIncision');
  assert(percutaneousMarker instanceof THREE.Group, 'Percutaneous incision marker must exist.');
  const expectedPercutaneousPoint = getAnteriorSkinSurfacePoint(testPos.x, testPos.y, 1);
  assert(expectedPercutaneousPoint, 'Test percutaneous entry must fall on the anterior skin surface.');
  assertVectorNear(
    percutaneousMarker.position,
    expectedPercutaneousPoint,
    1e-6,
    'Percutaneous marker must be projected to the skin at the selected X/Y entry'
  );
  const expectedNormal = getAnteriorSkinSurfaceNormal(testPos.x, testPos.y);
  assert(expectedNormal, 'Test incision must have an outward skin normal.');
  const markerNormal = new THREE.Vector3(0, 0, 1).applyQuaternion(percutaneousMarker.quaternion);
  assertVectorNear(markerNormal, expectedNormal, 1e-6, 'Incision ring must follow the local skin normal');

  // 14. Trajectory-based target intersection and 3D engagement checks.
  const rayOrigin = new THREE.Vector3(0, 0, 0);
  const rayDirection = new THREE.Vector3(0.6, 0.8, 0);
  const obliqueTarget = new THREE.Vector3(2.8, 10.4, 0);
  const obliqueEntryDepth = FulcrumKinematics.raySphereEntryDepth(
    rayOrigin,
    rayDirection,
    obliqueTarget,
    5
  );
  assertNear(obliqueEntryDepth ?? NaN, 7, 1e-6, 'Oblique insertion must stop at the first sphere intersection');

  const missDepth = FulcrumKinematics.raySphereEntryDepth(
    rayOrigin,
    rayDirection,
    new THREE.Vector3(100, 0, 0),
    10
  );
  assert(missDepth === null, 'An angled needle that misses the tumor sphere must not receive a target depth.');

  const lateralTip = new THREE.Vector3(100, 75, 0);
  const lateralTarget = new THREE.Vector3(100, 0, 0);
  assert(
    !FulcrumKinematics.isPointWithinSphere(lateralTip, lateralTarget, 10),
    'A tip aligned with the target plane but 75 mm lateral to the tumor must not be engaged.'
  );
  assert(
    FulcrumKinematics.isPointWithinSphere(new THREE.Vector3(100, 0, 0), lateralTarget, 10),
    'A tip within the tumor sphere must be treated as engaged.'
  );

  // 15. Acoustic coupling, B-mode vessel/ellipsoid slicing, and pull-back/safety evaluation.
  const coupledPose = evaluateArrayAcousticCoupling(
    new THREE.Vector3(-35, 10, 32),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 0, -1),
    50,
    (p) => isInsideLiver(p, 0),
    (p) => liverNormal(p),
    3.5,
    42
  );
  assert(coupledPose.coupledFraction > 0.5, 'Anterior liver array pose must achieve partial/full coupling');

  const overhangPose = evaluateArrayAcousticCoupling(
    new THREE.Vector3(-152, 25, 0),
    new THREE.Vector3(-1, 0, 0),
    new THREE.Vector3(0, 0, -1),
    50,
    (p) => isInsideLiver(p, 0),
    (p) => liverNormal(p)
  );
  assert(overhangPose.isOverhang && !overhangPose.hasCoupling, 'Array beyond lateral liver tip must flag overhang');

  const vesselCuts = intersectVesselsWithPlane(
    new THREE.Vector3(-10, -10, 20),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 0, -1),
    new THREE.Vector3(0, 1, 0),
    1.5,
    { kind: 'linear', halfWidthMm: 45, nearDepthMm: 0, farDepthMm: 85 },
    CollisionDetector.getVascularTree()
  );
  assert(vesselCuts.length >= 2, 'Transverse anterior ultrasound plane must intersect Portal Vein and IVC segments');

  const distalZone = {
    center: new THREE.Vector3(-32, -22, -8),
    axisX: new THREE.Vector3(1, 0, 0),
    axisY: new THREE.Vector3(0, 0, -1),
    axisZ: new THREE.Vector3(0, 1, 0),
    radiusX: 12,
    radiusY: 14,
    radiusZ: 12
  };
  const proximalPullbackZone = { ...distalZone, center: new THREE.Vector3(-32, -22, 6) };
  const singleCov = estimateCompositeTargetOverlap(new THREE.Vector3(-32, -22, 0), 14, [distalZone]);
  const pullbackCov = estimateCompositeTargetOverlap(
    new THREE.Vector3(-32, -22, 0),
    14,
    [distalZone, proximalPullbackZone]
  );
  assert(pullbackCov.coveragePercent > singleCov.coveragePercent, 'Pull-back dual zone must increase composite target coverage');

  const gasCut = intersectEllipsoidWithPlane(
    distalZone,
    new THREE.Vector3(-32, -22, 10),
    new THREE.Vector3(1, 0, 0),
    new THREE.Vector3(0, 0, -1),
    new THREE.Vector3(0, 1, 0),
    1.5
  );
  assert(gasCut.visible && gasCut.semiMajorMm > 10, 'Ablation ellipsoid must project visible microbubble ellipse into US slice');

  const subcapsularSafety = evaluateAblationSafety(
    [{ ...distalZone, center: new THREE.Vector3(-32, -22, 26), radiusX: 16, radiusY: 16, radiusZ: 16 }],
    new THREE.Vector3(-32, -22, 24),
    12
  );
  assert(subcapsularSafety.protrudesCapsule, 'Shallow subcapsular ablation zone must report capsular overhang');

  // 16. Custom 5mm trocar kinematics support
  instruments.setCustomNeedleTrocar(new THREE.Vector3(25, -40, 75), new THREE.Vector3(-0.3, 0.3, -0.9).normalize());
  instruments.updateNeedle('trocar', 'custom-trocar', new THREE.Vector3(), 70, 5, -5);
  assertVectorNear(
    instruments.getNeedleSegment().entry,
    new THREE.Vector3(25, -40, 75),
    1e-6,
    'Custom needle trocar fulcrum must drive needle entry origin'
  );
  instruments.setCustomNeedleTrocar(null);

  // 17. Couinaud Segments (I~VIII) & Anatomical Landmarks (Gallbladder & Falciform Ligament)
  assert(anatomy.couinaud instanceof Object, 'Couinaud anatomical elements must be initialized.');
  assert(anatomy.couinaud.gallbladder instanceof THREE.Group, 'Gallbladder assembly must exist.');
  assert(anatomy.couinaud.falciformLigament instanceof THREE.Group, 'Falciform ligament assembly must exist.');
  assert(anatomy.couinaud.fissureLines instanceof THREE.Group, 'Couinaud fissure lines must exist.');
  assert(anatomy.couinaud.segmentBadges instanceof THREE.Group, 'Couinaud segment badges group must exist.');
  assert(anatomy.couinaud.segmentBadges.children.length === 9, 'All 9 Couinaud badges (S1-S8 including S4a/S4b) must exist.');

  // Test Couinaud toggle
  anatomy.setCouinaudVisible(false);
  assert(!anatomy.couinaud.fissureLines.visible, 'Fissure lines should hide when Couinaud visibility is disabled.');
  assert(!anatomy.couinaud.segmentBadges.visible, 'Segment badges should hide when Couinaud visibility is disabled.');
  anatomy.setCouinaudVisible(true);
  assert(anatomy.couinaud.fissureLines.visible, 'Fissure lines should show when Couinaud visibility is enabled.');
  assert(anatomy.couinaud.segmentBadges.visible, 'Segment badges should show when Couinaud visibility is enabled.');

  // Verify gallbladder anatomical position in gallbladder fossa (between IVb and V, negative X)
  const gbMesh = anatomy.couinaud.gallbladder.getObjectByName('GallbladderMesh');
  assert(gbMesh instanceof THREE.Mesh, 'Gallbladder mesh must exist.');
  const gbFundus = anatomy.couinaud.gallbladder.getObjectByName('GallbladderFundus');
  assert(gbFundus instanceof THREE.Mesh, 'Gallbladder fundus must exist.');
  assert(gbFundus.position.x < 0, 'Gallbladder must be on the anatomical right/midline fossa (negative scene X).');
  assert(gbFundus.position.y < 0, 'Gallbladder fundus must peek at the inferior margin (negative scene Y).');

  console.log('PASS: kinematics round-trip and pitch sign');
  console.log('PASS: rendered needle, ultrasound plane, and ablation ellipsoid share world coordinates');
  console.log('PASS: lesion intersection, finite fan, and fixed-entry auto-align feasibility');
  console.log('PASS: 1.5mm ultrasound slab visibility and cross-section geometry');
  console.log('PASS: independent probe and needle-entry selectors');
  console.log('PASS: lesion port recommendations');
  console.log('PASS: ellipsoid geometric overlap estimate');
  console.log('PASS: needle-shaft surface clearance and vessel warnings');
  console.log('PASS: right-angle wedge optimizer point C calculation and in-plane coplanarity');
  console.log('PASS: DICOM LPS conversion and patient right/left scene orientation');
  console.log('PASS: non-overlapping illustrative lobe mesh proportions, complete tumor containment, and surgeon-view orientation');
  console.log('PASS: laparoscopic camera orientation (Left Liver on screen-right, Right Liver on screen-left)');
  console.log('PASS: anterior skin geometry, surface-projected incision markers, and dual-mode opacity control');
  console.log('PASS: trajectory-to-tumor intersection and 3D target engagement checks');
  console.log('PASS: LUS coupling, B-mode vessel/ablation cross-sections, pull-back safety, and custom 5mm trocar');
  console.log('PASS: Couinaud 8 segments, fissure lines, gallbladder and falciform ligament anatomical landmarks');
}

runTests();
