import * as THREE from 'three';
import { LESION_PRESETS, TROCAR_PRESETS } from '../config/presets';
import { LUS_PROBE, LusProbeSpec } from '../config/probe';
import {
  costalMarginPoint,
  evaluateArrayAcousticCoupling,
  isOverRibCage,
  liverNormal,
  liverValue,
  raySkinIntersection,
  sampleLiverSurface,
  segmentCrossesLiver
} from '../math/anatomyShapes';
import {
  blindIntrahepaticMm,
  checkNeedlePath,
  evaluateFreehandEntry,
  evaluateProbePort,
  evaluateTrocarNeedlePort,
  findAcousticWindows,
  FREEHAND_LIMITS,
  IN_PLANE_TOLERANCE_DEG,
  needleProbeGapMm,
  REFINEMENT,
  segmentDistance,
  evaluateFreehandPlan,
  solveFreehandNeedle,
  solveGuidedNeedle,
  solveLaparoscopicTrocarPorts,
  TROCAR_MIN_SEPARATION_MM
} from '../math/portPlanner';
import {
  forwardProbe,
  guideLateralAtDepth,
  guideLine,
  guideVisibleDepth,
  inverseProbe,
  isInLinearImage,
  toImage
} from '../math/sideViewProbe';
import { ANTERIOR_SKIN_SURFACE as SKIN, getAnteriorSkinSurfacePoint } from '../math/skinSurface';

type Test = [name: string, body: () => void];
const tests: Test[] = [];
const test = (name: string, body: () => void) => tests.push([name, body]);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function near(actual: number, expected: number, tol: number, message: string) {
  assert(Math.abs(actual - expected) <= tol, `${message}: ${actual} vs ${expected}`);
}

const BEAM_30: LusProbeSpec = { ...LUS_PROBE, guide: { ...LUS_PROBE.guide, angleReference: 'beam-axis' } };
const S5 = LESION_PRESETS['S5_S6'].tumorPosition;
const SUBCOSTAL = TROCAR_PRESETS.subcostal;

test('probe forward/inverse kinematics round-trip, including roll and four-way flex', () => {
  let seed = 7;
  const rand = (lo: number, hi: number) => {
    seed = (seed * 16807) % 2147483647;
    return lo + ((seed - 1) / 2147483646) * (hi - lo);
  };
  for (let i = 0; i < 200; i++) {
    const controls = {
      shaftPitchDeg: rand(-50, 50), shaftYawDeg: rand(-50, 50), insertionMm: rand(40, 250),
      rollDeg: rand(-170, 170), flexUpDownDeg: rand(-60, 60), flexLeftRightDeg: rand(-60, 60)
    };
    const pose = forwardProbe(SUBCOSTAL.pivotPosition, SUBCOSTAL.defaultDirection, controls);
    near(pose.arrayAxis.dot(pose.beamDir), 0, 1e-9, 'beam must be perpendicular to the array');
    near(pose.flexDeg, Math.hypot(controls.flexUpDownDeg, controls.flexLeftRightDeg), 1e-6, 'flex angle');
    const back = forwardProbe(SUBCOSTAL.pivotPosition, SUBCOSTAL.defaultDirection,
      inverseProbe(pose, SUBCOSTAL.defaultDirection));
    assert(back.arrayCenter.distanceTo(pose.arrayCenter) < 1e-6, 'array centre round-trip');
    assert(back.beamDir.distanceTo(pose.beamDir) < 1e-6, 'beam direction round-trip');
    assert(back.arrayAxis.distanceTo(pose.arrayAxis) < 1e-6, 'array axis round-trip');
  }
});

test('image plane contains the array axis (side-viewing), unlike the old transverse fan', () => {
  const pose = forwardProbe(SUBCOSTAL.pivotPosition, SUBCOSTAL.defaultDirection,
    { shaftPitchDeg: 0, shaftYawDeg: 0, insertionMm: 100, rollDeg: 0, flexUpDownDeg: 0, flexLeftRightDeg: 0 });
  near(pose.planeNormal.dot(pose.shaftDir), 0, 1e-9, 'a straight probe lies in its own image plane');
  const alongShaft = pose.arrayCenter.clone().addScaledVector(pose.shaftDir, 10);
  near(toImage(pose, alongShaft).w, 0, 1e-9, 'points along the shaft are in plane');
});

test('guide visible depth follows hole offset, image width and angle', () => {
  // Hole 30 mm behind the array centre, 50 mm image, 30 deg from the tip axis:
  // the line enters the image 5 mm from the hole and leaves it 55 mm from it.
  const tip = guideVisibleDepth(LUS_PROBE)!;
  near(tip.min, 5 * Math.tan(Math.PI / 6), 1e-9, 'enters the image');
  near(tip.max, 55 * Math.tan(Math.PI / 6), 1e-9, 'leaves the image');
  near(guideVisibleDepth(BEAM_30)!.max, LUS_PROBE.image.farDepthMm, 1e-9, 'beam-referenced line reaches the far edge');
});

test('guide line in world space matches its image-coordinate formula', () => {
  const pose = forwardProbe(SUBCOSTAL.pivotPosition, SUBCOSTAL.defaultDirection,
    { shaftPitchDeg: 10, shaftYawDeg: -20, insertionMm: 90, rollDeg: 35, flexUpDownDeg: 25, flexLeftRightDeg: -10 });
  for (const spec of [LUS_PROBE, BEAM_30]) {
    const g = guideLine(pose, spec);
    for (const v of [2, 10, 16]) {
      const u = guideLateralAtDepth(v, spec);
      const p = pose.arrayCenter.clone().addScaledVector(pose.arrayAxis, u).addScaledVector(pose.beamDir, v);
      const rel = p.clone().sub(g.hole);
      const off = rel.clone().addScaledVector(g.direction, -rel.dot(g.direction)).length();
      near(off, 0, 1e-9, 'point from the formula lies on the guide line');
      near(toImage(pose, p).w, 0, 1e-9, 'guide line lies in the image plane');
    }
  }
});

test('ray to skin lands on the anterior skin ellipsoid', () => {
  const origin = new THREE.Vector3(-20, 10, 0);
  for (const dir of [new THREE.Vector3(0, 0, 1), new THREE.Vector3(-0.5, 0.3, 0.8), new THREE.Vector3(0.2, -0.6, 0.7)]) {
    const hit = raySkinIntersection(origin, dir);
    assert(hit, 'ray must reach the skin');
    const onSkin = getAnteriorSkinSurfacePoint(hit.x, hit.y);
    assert(onSkin && onSkin.distanceTo(hit) < 1e-6, 'hit lies on the skin surface');
  }
  assert(raySkinIntersection(origin, new THREE.Vector3(0, 0, -1)) === null, 'posterior rays are not modelled');
  assert(SKIN.baseZ < 0, 'sanity');
});

test('analytic liver matches the drawn lobes and detects shafts through it', () => {
  for (const { point, normal } of sampleLiverSurface(10)) {
    near(liverValue(point), 1, 1e-9, 'sample on surface');
    near(normal.length(), 1, 1e-9, 'unit normal');
    assert(liverValue(point.clone().addScaledVector(normal, 2)) > 1, 'normal points outward');
  }
  assert(segmentCrossesLiver(new THREE.Vector3(-200, 25, -10), new THREE.Vector3(80, 25, -10)), 'through the centre');
  assert(!segmentCrossesLiver(new THREE.Vector3(-100, 25, 60), new THREE.Vector3(40, 25, 60)), 'above the liver');
});

test('rib-cage check follows the drawn costal margin', () => {
  for (const t of [-1.2, -0.6, 0, 0.6, 1.2]) {
    const { x, y } = costalMarginPoint(t);
    assert(isOverRibCage(x, y + 3), 'just cranial to the margin is over the ribs');
    assert(!isOverRibCage(x, y - 3), 'just caudal to the margin is abdominal wall');
  }
});

test('every acoustic window really images the target', () => {
  const windows = findAcousticWindows(S5);
  assert(windows.length > 0, 'S5/S6 has windows');
  for (const w of windows) {
    near(liverValue(w.point), 1, 1e-9, 'window on the liver surface');
    assert(w.depthMm >= LUS_PROBE.image.nearDepthMm && w.depthMm <= LUS_PROBE.image.farDepthMm, 'depth in image');
    assert(w.lateralMm <= LUS_PROBE.image.widthMm / 2, 'lateral in image');
  }
});

test('a feasible probe port yields a pose that images the target without crossing the liver', () => {
  const result = evaluateProbePort(SUBCOSTAL.pivotPosition, S5);
  assert(result.feasible && result.leastFlex, 'subcostal reaches S5/S6');
  const { pose } = result.leastFlex;
  const t = toImage(pose, S5);
  assert(Math.abs(t.w) < 0.5, `target in plane (off by ${t.w.toFixed(2)} mm)`);
  assert(isInLinearImage(t.u, t.v), 'target inside the linear image');
  near(liverValue(pose.arrayCenter), 1, 1e-9, 'array lies on the liver surface');
  assert(pose.flexDeg <= LUS_PROBE.maxFlexDeg, 'flex within limit');
  assert(!segmentCrossesLiver(pose.pivot, pose.joint), 'shaft stays outside the liver');
});

test('guided needle: skin entry, hole and target are collinear and the needle reaches the target', () => {
  const result = solveGuidedNeedle(SUBCOSTAL.pivotPosition, S5, BEAM_30);
  assert(result.feasible && result.leastFlex, 'beam-referenced 30 deg guide reaches S5/S6');
  for (const s of result.solutions) {
    const g = guideLine(s.pose, BEAM_30);
    const onSkin = getAnteriorSkinSurfacePoint(s.skinEntry.x, s.skinEntry.y);
    assert(onSkin && onSkin.distanceTo(s.skinEntry) < 1e-6, 'entry on the skin');
    const fromHole = s.skinEntry.clone().sub(g.hole).normalize();
    near(fromHole.dot(g.direction), -1, 1e-9, 'skin entry lies behind the hole on the guide line');
    assert(s.guideMissMm <= 1.5 + 1e-9, `guide passes the target (miss ${s.guideMissMm.toFixed(2)} mm)`);
    const t = toImage(s.pose, S5);
    assert(isInLinearImage(t.u, t.v), 'target visible in the image');
  }
});

test('guided needle with the measured probe reaches S5/S6 and refuses a target deeper than the guide', () => {
  const ok = solveGuidedNeedle(SUBCOSTAL.pivotPosition, S5, LUS_PROBE);
  assert(ok.feasible, 'S5/S6 lies within the 3-32 mm the guide line covers');
  const shallow = { ...LUS_PROBE, image: { ...LUS_PROBE.image, widthMm: 30 },
    guide: { ...LUS_PROBE.guide, holeOffsetMm: 15 } };
  const refused = solveGuidedNeedle(SUBCOSTAL.pivotPosition, S5, shallow);
  assert(!refused.feasible && refused.reasons[0] === 'guide-too-deep', `reason: ${refused.reasons.join(', ')}`);
});

test('needle path checks: length, vessel clearance and tilt fail independently', () => {
  const far = getAnteriorSkinSurfacePoint(100, -100)!;
  assert(checkNeedlePath(far, S5, { usableLengthMm: 50, vesselClearanceMm: 5, maxSkinTiltDeg: 89 }).reasons
    .includes('needle-too-long'), 'short needle');
  const straight = getAnteriorSkinSurfacePoint(S5.x, S5.y)!;
  const r = checkNeedlePath(straight, S5);
  assert(!r.reasons.includes('needle-tilt'), 'a needle straight down is not tilted');
  const free = evaluateFreehandEntry(straight, S5);
  assert(free.needleBeamAngleDeg !== undefined || free.reasons.length > 0, 'result explains itself');
});

test('segment distance: crossing, parallel, skew and end-to-end cases', () => {
  const v = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  near(segmentDistance(v(-1, 0, 0), v(1, 0, 0), v(0, -1, 0), v(0, 1, 0)), 0, 1e-12, 'crossing');
  near(segmentDistance(v(0, 0, 0), v(10, 0, 0), v(0, 3, 0), v(10, 3, 0)), 3, 1e-12, 'parallel');
  near(segmentDistance(v(-1, 0, 0), v(1, 0, 0), v(0, -1, 4), v(0, 1, 4)), 4, 1e-12, 'skew');
  near(segmentDistance(v(0, 0, 0), v(1, 0, 0), v(4, 0, 0), v(6, 0, 0)), 3, 1e-12, 'collinear gap');
});

const S7 = LESION_PRESETS['S7_S8'].tumorPosition;
const S2 = LESION_PRESETS['S2_S3'].tumorPosition;

test('every freehand entry keeps the needle in plane, visible, clear of the probe and on target', () => {
  for (const [target, port] of [[S5, SUBCOSTAL], [S2, TROCAR_PRESETS.subxiphoid], [S7, TROCAR_PRESETS.itt]] as const) {
    const plan = solveFreehandNeedle(port.pivotPosition, target, 20);
    assert(plan.feasible, 'each preset has freehand entries from its port');
    for (const e of plan.entries) {
      const pose = e.probe.pose;
      // The whole needle lies in the image plane, not just its direction.
      near(toImage(pose, e.skin).w, 0, 1e-6, 'skin entry in the image plane');
      near(toImage(pose, target).w, 0, 1e-6, 'target in the image plane');
      const rock = THREE.MathUtils.radToDeg(pose.beamDir.angleTo(liverNormal(e.probe.window.point).negate()));
      assert(rock <= IN_PLANE_TOLERANCE_DEG + 1e-6, `probe rock ${rock.toFixed(2)} deg`);
      const g = toImage(pose, target);
      assert(isInLinearImage(g.u, g.v), 'target in the image');
      assert(needleProbeGapMm(pose, e.skin, target) >= FREEHAND_LIMITS.probeClearanceMm, 'clear of the probe');
      // Recompute the blind length more finely than the planner did.
      assert(blindIntrahepaticMm(pose, e.skin, target, LUS_PROBE, 0.25) <= FREEHAND_LIMITS.maxBlindMm + 1, 'visible in liver');
      assert(e.probe.needleBeamAngleDeg >= FREEHAND_LIMITS.minNeedleBeamDeg, 'not along the beam');
      assert(e.needle.feasible && pose.flexDeg <= LUS_PROBE.maxFlexDeg, 'needle and probe limits');
    }
  }
});

test('S7/S8: the guide cannot reach it, a freehand in-plane needle can, below the costal margin', () => {
  assert(solveGuidedNeedle(SUBCOSTAL.pivotPosition, S7).reasons[0] === 'guide-too-deep', 'guide refuses');
  const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, S7);
  const clean = plan.entries.filter(e => !e.warnings.length);
  assert(clean.length > 0, 'some freehand entries are not over the rib cage');
  assert(toImage(clean[0].probe.pose, S7).v > 40, 'deeper than the guide line reaches');
});

test('a needle aimed through the array is refused as hitting the probe; one beside it is not', () => {
  const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, S5);
  const entry = plan.entries[0];
  const pose = entry.probe.pose;
  const through = raySkinIntersection(S5, pose.arrayCenter.clone().sub(S5))!;
  assert(needleProbeGapMm(pose, through, S5) < 0, 'straight through the array face');
  assert(needleProbeGapMm(pose, entry.skin, S5) >= FREEHAND_LIMITS.probeClearanceMm, 'planned entry clears it');
});

// --- coarse search, fine decision, visible margins -------------------------------------

test('no entry is called feasible unless it passes at fine resolution', () => {
  // A 1 mm blind-length sampling let entries over the 10 mm limit through (22 of 46 for S7/S8).
  for (const target of [S5, S2, S7]) {
    const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, target);
    assert(plan.entries.length > 0, 'still feasible somewhere');
    for (const e of plan.entries) {
      const blind = blindIntrahepaticMm(e.probe.pose, e.skin, target, LUS_PROBE, 0.05);
      assert(blind <= FREEHAND_LIMITS.maxBlindMm + 0.2, `fine blind ${blind.toFixed(2)} mm`);
    }
  }
});

test('an entry marked robust stays feasible anywhere within the skin tolerance', () => {
  const windows = findAcousticWindows(S5);
  const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, S5);
  const robust = plan.entries.filter(e => e.robust);
  assert(robust.length > 0, 'some entries are robust');
  let seed = 11;
  const rand = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
  for (const e of robust.slice(0, 40)) {
    for (let k = 0; k < 3; k++) {
      // Off-lattice points: the 1 mm refinement grid must not hide a failure between nodes.
      const r = REFINEMENT.skinToleranceMm;
      const p = getAnteriorSkinSurfacePoint(e.skin.x + (rand() * 2 - 1) * r, e.skin.y + (rand() * 2 - 1) * r)!;
      const again = evaluateFreehandPlan(SUBCOSTAL.pivotPosition, p, S5, LUS_PROBE, windows,
        FREEHAND_LIMITS, REFINEMENT.fineBlindStepMm);
      assert(again.entry, `robust entry (${e.skin.x.toFixed(0)}, ${e.skin.y.toFixed(0)}) fails 2 mm away: ${again.reasons}`);
    }
  }
  assert(plan.entries.some(e => !e.robust) || plan.coarseCount > plan.entries.length,
    'the refinement actually changes some coarse decisions');
});

test('every entry reports each margin against its threshold', () => {
  const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, S7);
  for (const e of plan.entries) {
    const m = e.margins;
    for (const key of ['probeGap', 'blind', 'needleBeam', 'rock', 'vessel', 'needleLength', 'flex'] as const) {
      assert(Number.isFinite(m[key].value) && Number.isFinite(m[key].limit), `${key} present`);
      assert(m[key].margin >= -1e-6, `${key} margin ${m[key].margin} on a feasible entry`);
    }
    near(m.probeGap.margin, m.probeGap.value - FREEHAND_LIMITS.probeClearanceMm, 1e-9, 'gap margin');
    near(m.blind.margin, FREEHAND_LIMITS.maxBlindMm - m.blind.value, 1e-9, 'blind margin');
  }
});

test('the plan lists candidates and poses nothing by itself', () => {
  const plan = solveFreehandNeedle(SUBCOSTAL.pivotPosition, S5);
  assert(!('shortest' in plan), 'no automatic pick');
  for (let i = 1; i < plan.entries.length; i++) {
    assert(plan.entries[i - 1].needle.lengthMm <= plan.entries[i].needle.lengthMm, 'sorted by needle length');
  }
});

// --- laparoscopic trocar-guided needle planning --------------------------------------

test('laparoscopic trocar needle port rejects same-port and clashing ports < 40mm', () => {
  const same = evaluateTrocarNeedlePort(SUBCOSTAL.pivotPosition, SUBCOSTAL.pivotPosition, S5);
  assert(!same.feasible && same.reasons.includes('same-trocar-port'), 'same trocar port rejected');

  const closePoint = getAnteriorSkinSurfacePoint(SUBCOSTAL.pivotPosition.x + 18, SUBCOSTAL.pivotPosition.y + 10)!;
  const close = evaluateTrocarNeedlePort(SUBCOSTAL.pivotPosition, closePoint, S5);
  assert(close.portSeparationMm < TROCAR_MIN_SEPARATION_MM, 'test point is within clashing threshold');
  assert(!close.feasible && close.reasons.includes('trocar-ports-too-close'), 'clashing trocar rejected');
});

test('laparoscopic trocar planner finds coplanar standard and custom 5mm trocars clear of probe & camera', () => {
  const presets = (['subxiphoid', 'subcostal', 'itt'] as const).map(id => ({
    id,
    name: TROCAR_PRESETS[id].name,
    pivot: TROCAR_PRESETS[id].pivotPosition
  }));
  const plan = solveLaparoscopicTrocarPorts(
    SUBCOSTAL.pivotPosition,
    S5,
    presets,
    TROCAR_PRESETS.umbilical.pivotPosition,
    24
  );
  assert(plan.feasible, 'S5 has feasible laparoscopic trocar solutions');
  assert(plan.presetResults.length === 3, 'all 3 working trocars evaluated');
  assert(plan.customEntries.length > 0, 'custom 5mm trocar positions found');
  for (const cand of [...plan.presetResults.filter(r => r.feasible), ...plan.customEntries]) {
    assert(cand.portSeparationMm >= TROCAR_MIN_SEPARATION_MM, 'clears LUS probe trocar');
    assert(cand.pivot.distanceTo(TROCAR_PRESETS.umbilical.pivotPosition) >= 35, 'clears umbilical scope');
    const pose = cand.entry!.probe.pose;
    near(toImage(pose, cand.pivot).w, 0, 1e-6, 'trocar pivot lies in US plane');
    near(toImage(pose, S5).w, 0, 1e-6, 'target lies in US plane');
  }
});

test('array acoustic coupling: smooth contact passes, edge overhangs and extreme gaps fail', () => {
  const result = evaluateProbePort(SUBCOSTAL.pivotPosition, S5);
  assert(result.feasible && result.leastFlex, 'subcostal probe port finds feasible acoustic contact on S5');
  const { pose } = result.leastFlex;

  const okCoupling = evaluateArrayAcousticCoupling(
    pose.arrayCenter,
    pose.arrayAxis,
    pose.beamDir,
    LUS_PROBE.image.widthMm,
    3.5,
    42
  );
  assert(okCoupling.hasCoupling, 'linear array on smooth anterior surface must achieve valid acoustic coupling');
  assert(!okCoupling.isOverhang, 'array on anterior surface must not overhang');
  assert(okCoupling.maxGapMm <= 3.5, `gap within limit (got ${okCoupling.maxGapMm.toFixed(2)} mm)`);

  // Severe overhang off the lateral liver tip (extending past rightExtent)
  const tipPoint = new THREE.Vector3(-148, 25, -10);
  const lateralAxis = new THREE.Vector3(-1, 0, 0);
  const overhangCoupling = evaluateArrayAcousticCoupling(tipPoint, lateralAxis, new THREE.Vector3(0, 0, -1), 50, 3.5, 42);
  assert(!overhangCoupling.hasCoupling && overhangCoupling.isOverhang, 'array extending past liver tip must fail as overhang');

  // Strict gap limit triggers failure
  const strictCoupling = evaluateArrayAcousticCoupling(pose.arrayCenter, pose.arrayAxis, pose.beamDir, LUS_PROBE.image.widthMm, 0.1, 42);
  assert(!strictCoupling.hasCoupling, 'unrealistically strict 0.1mm gap tolerance must reject natural tissue curvature');
});

let failed = 0;
for (const [name, body] of tests) {
  try {
    body();
    console.log(`PASS: ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL: ${name}\n      ${(error as Error).message}`);
  }
}
if (failed) {
  console.log(`\n${failed} of ${tests.length} planner tests failed.`);
  (globalThis as { process?: { exitCode?: number } }).process!.exitCode = 1;
}
