import * as THREE from 'three';
import { CollisionDetector, VesselSegment } from '../math/collision';
import { TROCAR_PRESETS } from '../config/presets';
import { ANTERIOR_SKIN_SURFACE, getAnteriorSkinSurfaceNormal, getAnteriorSkinSurfacePoint } from '../math/skinSurface';
import { COSTAL_MARGIN, costalMarginPoint } from '../math/anatomyShapes';
import { buildIllustrativeLobes } from './LiverLobeBuilder';
import { PatientAnatomyContext } from '../math/patientAnatomy';
import { AnatomyContext } from '../math/anatomyContext';
import { CouinaudBuilder, CouinaudVisualElements } from './CouinaudSegments';

export interface AnatomyMeshes {
  group: THREE.Group;
  abdominalDome: THREE.Mesh;
  skinDome: THREE.Mesh;
  skinIncisionMarkers: THREE.Group;
  costalMarginLine: THREE.Line;
  intercostalRibs: THREE.Group;
  landmarks: THREE.Group;
  liverGroup: THREE.Group;
  patientAnatomyGroup: THREE.Group;
  tumorMesh: THREE.Mesh;
  marginMesh: THREE.Mesh;
  vesselsGroup: THREE.Group;
  vesselMeshes: Map<string, THREE.Mesh>;
  couinaud: CouinaudVisualElements;
  updateTumor(position: THREE.Vector3, diameter: number, margin: number): void;
  setVesselAlert(isAlert: boolean): void;
  setSkinOpacity(opacity: number): void;
  updatePercutaneousIncision(position: THREE.Vector3): void;
  syncPatientAnatomy(context: AnatomyContext | null): void;
  setCouinaudVisible(visible: boolean): void;
}

export class AnatomyBuilder {
  /**
   * Build complete procedural anatomy
   */
  public static build(): AnatomyMeshes {
    const group = new THREE.Group();
    group.name = 'AnatomyRoot';

    // 1. Abdominal Wall Dome (Pneumoperitoneum ~14mmHg)
    const createAnteriorDomeGeometry = (
      radiusX: number,
      radiusY: number,
      radiusZ: number,
      baseZ: number,
      widthSegments: number,
      heightSegments: number
    ) => {
      const geometry = new THREE.SphereGeometry(1, widthSegments, heightSegments, 0, Math.PI * 2, 0, Math.PI / 2);
      geometry.scale(radiusX, radiusZ, radiusY);
      geometry.rotateX(Math.PI / 2);
      geometry.translate(ANTERIOR_SKIN_SURFACE.centerX, ANTERIOR_SKIN_SURFACE.centerY, baseZ);
      return geometry;
    };

    const domeGeom = createAnteriorDomeGeometry(143, 158, 128, -31, 48, 24);

    const domeMat = new THREE.MeshPhysicalMaterial({
      color: 0x244265,
      transparent: true,
      opacity: 0.15,
      roughness: 0.2,
      metalness: 0.1,
      transmission: 0.6,
      thickness: 3.0,
      wireframe: false,
      depthWrite: false,
      side: THREE.DoubleSide
    });
    const abdominalDome = new THREE.Mesh(domeGeom, domeMat);
    abdominalDome.name = 'AbdominalWallDome';
    group.add(abdominalDome);

    // Subtle dome wireframe grid
    const domeWireMat = new THREE.MeshBasicMaterial({
      color: 0x00d2ff,
      wireframe: true,
      transparent: true,
      opacity: 0.08
    });
    const domeWire = new THREE.Mesh(domeGeom, domeWireMat);
    group.add(domeWire);

    // 1b. Realistic Epidermal Skin Layer (Human skin tone PBR with subcutaneous depth)
    const skinGeom = createAnteriorDomeGeometry(
      ANTERIOR_SKIN_SURFACE.radiusX,
      ANTERIOR_SKIN_SURFACE.radiusY,
      ANTERIOR_SKIN_SURFACE.radiusZ,
      ANTERIOR_SKIN_SURFACE.baseZ,
      54,
      30
    );

    const skinMat = new THREE.MeshPhysicalMaterial({
      color: 0xdfaa8b, // Natural warm epidermal skin tone
      roughness: 0.55,
      metalness: 0.02,
      transmission: 0.25,
      thickness: 2.5,
      transparent: true,
      opacity: 0.25, // default in translucent MIS planning mode
      depthWrite: false,
      side: THREE.DoubleSide,
      clearcoat: 0.15,
      clearcoatRoughness: 0.3
    });
    const skinDome = new THREE.Mesh<THREE.BufferGeometry, THREE.MeshPhysicalMaterial>(skinGeom, skinMat);
    skinDome.name = 'RealisticEpidermalSkin';
    group.add(skinDome);
    const illustrativeSkinGeom: THREE.BufferGeometry = skinGeom;

    // Save baseline illustrative trocar pivots & directions for reset from patient mode
    const defaultTrocarSnapshots = new Map<string, { pivot: THREE.Vector3; dir: THREE.Vector3 }>();
    for (const [id, def] of Object.entries(TROCAR_PRESETS)) {
      defaultTrocarSnapshots.set(id, {
        pivot: def.pivotPosition.clone(),
        dir: def.defaultDirection.clone()
      });
    }

    // Skin Incision Markers (Trocar and needle entry sites on skin surface)
    const skinIncisionMarkers = new THREE.Group();
    skinIncisionMarkers.name = 'SkinIncisionMarkers';

    const createIncisionMarker = (
      name: string,
      x: number,
      y: number,
      color: number,
      radius: number = 5
    ) => {
      const surfacePoint = getAnteriorSkinSurfacePoint(x, y, 1);
      const surfaceNormal = getAnteriorSkinSurfaceNormal(x, y);
      if (!surfacePoint || !surfaceNormal) {
        throw new Error(`Incision marker ${name} lies outside the illustrative skin surface.`);
      }

      const markerGroup = new THREE.Group();
      markerGroup.name = name;
      markerGroup.position.copy(surfacePoint);
      markerGroup.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), surfaceNormal);

      const ringGeom = new THREE.RingGeometry(radius - 1.2, radius + 1.2, 24);
      const ringMat = new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide });
      markerGroup.add(new THREE.Mesh(ringGeom, ringMat));

      const slitPts = [new THREE.Vector3(-radius, 0, 0.5), new THREE.Vector3(radius, 0, 0.5)];
      const slitLine = new THREE.Line(
        new THREE.BufferGeometry().setFromPoints(slitPts),
        new THREE.LineBasicMaterial({ color: 0xffffff, linewidth: 2 })
      );
      markerGroup.add(slitLine);

      return markerGroup;
    };

    skinIncisionMarkers.add(createIncisionMarker(
      'UmbilicalIncision',
      TROCAR_PRESETS.umbilical.pivotPosition.x,
      TROCAR_PRESETS.umbilical.pivotPosition.y,
      0x00d2ff,
      6
    ));
    skinIncisionMarkers.add(createIncisionMarker(
      'SubxiphoidIncision',
      TROCAR_PRESETS.subxiphoid.pivotPosition.x,
      TROCAR_PRESETS.subxiphoid.pivotPosition.y,
      0x9d4edd,
      4
    ));
    skinIncisionMarkers.add(createIncisionMarker(
      'SubcostalIncision',
      TROCAR_PRESETS.subcostal.pivotPosition.x,
      TROCAR_PRESETS.subcostal.pivotPosition.y,
      0x00ff66,
      7
    ));
    skinIncisionMarkers.add(createIncisionMarker(
      'ITTIncision',
      TROCAR_PRESETS.itt.pivotPosition.x,
      TROCAR_PRESETS.itt.pivotPosition.y,
      0xffb800,
      6
    ));

    const percutaneousIncision = createIncisionMarker('PercutaneousIncision', -65, 0, 0xff3b30, 3.5);
    skinIncisionMarkers.add(percutaneousIncision);
    group.add(skinIncisionMarkers);

    // 2. Costal Margin Line & Ribs
    const costalMarginPoints: THREE.Vector3[] = [];
    // Arc tracing xiphoid down along both costal margins
    // Same arc the planner uses for its rib-cage check, laid on the skin surface.
    for (let t = -COSTAL_MARGIN.maxAngle; t <= COSTAL_MARGIN.maxAngle + 1e-9; t += 0.05) {
      const { x, y } = costalMarginPoint(t);
      const onSkin = getAnteriorSkinSurfacePoint(x, y, 1.5);
      if (onSkin) costalMarginPoints.push(onSkin);
    }
    const costalGeom = new THREE.BufferGeometry().setFromPoints(costalMarginPoints);
    const costalMat = new THREE.LineBasicMaterial({
      color: 0x00d2ff,
      transparent: true,
      opacity: 0.65,
      linewidth: 2
    });
    const costalMarginLine = new THREE.Line(costalGeom, costalMat);
    group.add(costalMarginLine);

    // Intercostal Rib Arcs (focused on right 7th, 8th, 9th ribs for ITT context)
    const intercostalRibs = new THREE.Group();
    for (let i = 0; i < 4; i++) {
      const ribPts: THREE.Vector3[] = [];
      const yOffset = 25 + i * 18;
      for (let theta = 0.1; theta <= 1.4; theta += 0.08) {
        const x = -Math.cos(theta) * (110 - i * 4);
        const y = yOffset - theta * 12;
        const z = Math.sin(theta) * 60 + 5;
        ribPts.push(new THREE.Vector3(x, y, z));
      }
      const ribCurve = new THREE.CatmullRomCurve3(ribPts);
      const ribTubeGeom = new THREE.TubeGeometry(ribCurve, 20, 3.2, 8, false);
      const ribMat = new THREE.MeshStandardMaterial({
        color: 0x78909c,
        roughness: 0.5,
        transparent: true,
        opacity: 0.45
      });
      const ribMesh = new THREE.Mesh(ribTubeGeom, ribMat);
      intercostalRibs.add(ribMesh);
    }
    group.add(intercostalRibs);

    // 3. Anatomical Landmarks
    const landmarks = new THREE.Group();
    // Umbilicus marker
    const umbilicusRingGeom = new THREE.RingGeometry(4, 7, 24);
    const umbilicusMat = new THREE.MeshBasicMaterial({ color: 0x00d2ff, side: THREE.DoubleSide });
    const umbilicusMesh = new THREE.Mesh(umbilicusRingGeom, umbilicusMat);
    umbilicusMesh.position.set(0, -90, 85);
    umbilicusMesh.rotateX(-Math.PI * 0.15);
    landmarks.add(umbilicusMesh);

    // Xiphoid Process marker
    const xiphoidGeom = new THREE.ConeGeometry(5, 12, 16);
    const xiphoidMat = new THREE.MeshStandardMaterial({ color: 0xe0e0e0, roughness: 0.3 });
    const xiphoidMesh = new THREE.Mesh(xiphoidGeom, xiphoidMat);
    xiphoidMesh.position.set(0, 90, 78);
    xiphoidMesh.rotateZ(Math.PI);
    landmarks.add(xiphoidMesh);

    // Patient-side badges are anchored to anatomy and face each active camera.
    const addPatientSideLabel = (side: 'R' | 'L', x: number) => {
      const labelGroup = new THREE.Group();
      labelGroup.name = side === 'R' ? 'PatientRightLabel' : 'PatientLeftLabel';
      labelGroup.userData.isPatientSideBillboard = true;
      labelGroup.position.set(x, 58, 28);

      const color = side === 'R' ? 0x5ce1e6 : 0xffb800;
      const badge = new THREE.Mesh(
        new THREE.CircleGeometry(10, 24),
        new THREE.MeshBasicMaterial({
          color,
          transparent: true,
          opacity: 0.24,
          depthTest: false,
          depthWrite: false
        })
      );
      badge.renderOrder = 10;
      labelGroup.add(badge);

      const strokes: Array<[number, number]> = side === 'R'
        ? [
            [-4, -6], [-4, 6], [-4, 6], [2, 6], [2, 6], [5, 4],
            [5, 4], [5, 2], [5, 2], [2, 0], [2, 0], [-4, 0],
            [-4, 0], [5, -6]
          ]
        : [
            [-4, 6], [-4, -6], [-4, -6], [5, -6]
          ];
      const points: THREE.Vector3[] = [];
      for (const [xPoint, yPoint] of strokes) {
        points.push(new THREE.Vector3(xPoint, yPoint, 0.25));
      }
      const glyph = new THREE.LineSegments(
        new THREE.BufferGeometry().setFromPoints(points),
        new THREE.LineBasicMaterial({ color: 0xffffff, depthTest: false, depthWrite: false })
      );
      glyph.renderOrder = 11;
      labelGroup.add(glyph);
      landmarks.add(labelGroup);
    };

    addPatientSideLabel('R', -128);
    addPatientSideLabel('L', 128);

    // Gallbladder landmark label
    const gbLabel = new THREE.Group();
    gbLabel.name = 'GallbladderLabel';
    gbLabel.userData.isPatientSideBillboard = true;
    gbLabel.position.set(-12, -43, 23);
    const gbBadge = new THREE.Mesh(
      new THREE.CircleGeometry(6, 20),
      new THREE.MeshBasicMaterial({ color: 0x43a047, transparent: true, opacity: 0.35, depthTest: false })
    );
    gbBadge.renderOrder = 10;
    gbLabel.add(gbBadge);
    landmarks.add(gbLabel);

    group.add(landmarks);

    // 4. Illustrative hepatic lobes; these are not Couinaud segment masks.
    const liverGroup = new THREE.Group();
    liverGroup.name = 'LiverParenchyma';

    const { rightLobe, leftLobe } = buildIllustrativeLobes();
    liverGroup.add(rightLobe, leftLobe);

    // Diaphragmatic Dome surface indicator (for S7/S8 high dome)
    const domeCoverGeom = new THREE.SphereGeometry(68, 24, 12, 0, Math.PI * 2, 0, Math.PI * 0.35);
    domeCoverGeom.scale(1.15, 0.9, 0.75);
    domeCoverGeom.translate(-35, 52, -18);
    const domeCoverMat = new THREE.MeshBasicMaterial({
      color: 0xffb800,
      wireframe: true,
      transparent: true,
      opacity: 0.18
    });
    const domeCover = new THREE.Mesh(domeCoverGeom, domeCoverMat);
    domeCover.name = 'DiaphragmaticDome';
    liverGroup.add(domeCover);

    group.add(liverGroup);

    // 4b. Couinaud Segments (I~VIII), Gallbladder & Falciform Ligament
    const couinaud = CouinaudBuilder.build();
    group.add(couinaud.group);

    // 5. Target Tumor & Safety Margin
    const tumorGeom = new THREE.SphereGeometry(10, 32, 24); // 20mm default diameter
    const tumorMat = new THREE.MeshStandardMaterial({
      color: 0xff3b30,
      emissive: 0xaa1010,
      emissiveIntensity: 0.4,
      roughness: 0.25,
      metalness: 0.2
    });
    const tumorMesh = new THREE.Mesh(tumorGeom, tumorMat);
    tumorMesh.name = 'TargetTumor';
    group.add(tumorMesh);

    // Safety margin halo shell
    const marginGeom = new THREE.SphereGeometry(15, 32, 24); // +5mm margin radius
    const marginMat = new THREE.MeshPhysicalMaterial({
      color: 0xffb800,
      transparent: true,
      opacity: 0.22,
      roughness: 0.1,
      transmission: 0.5,
      depthWrite: false,
      wireframe: false
    });
    const marginMesh = new THREE.Mesh(marginGeom, marginMat);
    marginMesh.name = 'SafetyMargin';
    group.add(marginMesh);

    // 6. Critical Vascular Network (IVC and Portal Vein)
    const vesselsGroup = new THREE.Group();
    vesselsGroup.name = 'CriticalVessels';
    const vesselMeshes = new Map<string, THREE.Mesh>();

    const vascularTree = CollisionDetector.getVascularTree();
    for (const v of vascularTree) {
      const dir = new THREE.Vector3().subVectors(v.end, v.start);
      const length = dir.length();
      const center = new THREE.Vector3().addVectors(v.start, v.end).multiplyScalar(0.5);

      const geom = new THREE.CylinderGeometry(v.radius, v.radius, length, 24);
      // Orient cylinder along dir
      const cylMesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({
        color: v.color,
        roughness: 0.3,
        metalness: 0.15,
        transparent: true,
        opacity: 0.88
      }));

      cylMesh.position.copy(center);
      cylMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
      cylMesh.name = v.name;

      vesselsGroup.add(cylMesh);
      vesselMeshes.set(v.name, cylMesh);
    }
    group.add(vesselsGroup);

    const patientAnatomyGroup = new THREE.Group();
    patientAnatomyGroup.name = 'PatientAnatomyRoot';
    patientAnatomyGroup.visible = false;
    group.add(patientAnatomyGroup);

    const clearPatientGroup = () => {
      for (const child of [...patientAnatomyGroup.children]) {
        patientAnatomyGroup.remove(child);
        const pts = child as THREE.Points;
        pts.geometry?.dispose();
        (pts.material as THREE.Material | undefined)?.dispose();
      }
    };

    const buildPatientSkinGeometry = (context: AnatomyContext): THREE.BufferGeometry | null => {
      const bounds = context.sceneBounds?.();
      if (!bounds) return null;
      const nx = 44;
      const ny = 44;
      const grid: (THREE.Vector3 | null)[][] = [];
      for (let ix = 0; ix < nx; ix++) {
        const col: (THREE.Vector3 | null)[] = [];
        const x = bounds.minX + (ix / (nx - 1)) * (bounds.maxX - bounds.minX);
        for (let iy = 0; iy < ny; iy++) {
          const y = bounds.minY + (iy / (ny - 1)) * (bounds.maxY - bounds.minY);
          const p = getAnteriorSkinSurfacePoint(x, y, 0);
          col.push(p && p.z >= bounds.minSkinZ ? p : null);
        }
        grid.push(col);
      }

      const positions: number[] = [];
      const pushTri = (a: THREE.Vector3, b: THREE.Vector3, c: THREE.Vector3) => {
        positions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
      };
      for (let ix = 0; ix < nx - 1; ix++) {
        for (let iy = 0; iy < ny - 1; iy++) {
          const p00 = grid[ix][iy];
          const p10 = grid[ix + 1][iy];
          const p01 = grid[ix][iy + 1];
          const p11 = grid[ix + 1][iy + 1];
          if (p00 && p10 && p01 && p11) {
            pushTri(p00, p10, p11);
            pushTri(p00, p11, p01);
          }
        }
      }
      if (!positions.length) return null;
      const geom = new THREE.BufferGeometry();
      geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geom.computeVertexNormals();
      return geom;
    };

    const updateIncisionMarkerPose = (name: string, x: number, y: number) => {
      const marker = skinIncisionMarkers.getObjectByName(name);
      if (!marker) return;
      const pt = getAnteriorSkinSurfacePoint(x, y, 1);
      const n = getAnteriorSkinSurfaceNormal(x, y);
      marker.visible = !!pt && !!n;
      if (pt && n) {
        marker.position.copy(pt);
        marker.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n);
      }
    };

    // Methods
    const updateTumor = (pos: THREE.Vector3, diameter: number, margin: number) => {
      tumorMesh.position.copy(pos);
      const tumorRadius = diameter * 0.5;
      tumorMesh.scale.setScalar(tumorRadius / 10); // base geom radius is 10

      marginMesh.position.copy(pos);
      const totalRadius = tumorRadius + margin;
      marginMesh.scale.setScalar(totalRadius / 15); // base geom radius is 15
    };

    const setVesselAlert = (isAlert: boolean) => {
      for (const [, mesh] of vesselMeshes) {
        const mat = mesh.material as THREE.MeshStandardMaterial;
        if (isAlert) {
          mat.emissive.setHex(0xff0020);
          mat.emissiveIntensity = 0.6;
        } else {
          mat.emissive.setHex(0x000000);
          mat.emissiveIntensity = 0.0;
        }
      }
    };

    const setSkinOpacity = (opacity: number) => {
      const clamped = Math.max(0, Math.min(1, opacity));
      skinMat.opacity = clamped;
      skinMat.depthWrite = clamped > 0.65;
      skinMat.transparent = clamped < 0.99;
    };

    const updatePercutaneousIncision = (pos: THREE.Vector3) => {
      const surfacePoint = getAnteriorSkinSurfacePoint(pos.x, pos.y, 1);
      const surfaceNormal = getAnteriorSkinSurfaceNormal(pos.x, pos.y);
      percutaneousIncision.visible = !!surfacePoint && !!surfaceNormal;
      if (surfacePoint && surfaceNormal) {
        percutaneousIncision.position.copy(surfacePoint);
        percutaneousIncision.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), surfaceNormal);
      }
    };

    const syncPatientAnatomy = (context: AnatomyContext | null) => {
      clearPatientGroup();
      if (!context) {
        patientAnatomyGroup.visible = false;
        liverGroup.visible = true;
        couinaud.group.visible = true;
        vesselsGroup.visible = true;
        intercostalRibs.visible = true;
        costalMarginLine.visible = true;
        if (skinDome.geometry !== illustrativeSkinGeom) {
          skinDome.geometry.dispose();
          skinDome.geometry = illustrativeSkinGeom;
        }
        for (const [id, snap] of defaultTrocarSnapshots) {
          if (TROCAR_PRESETS[id]) {
            TROCAR_PRESETS[id].pivotPosition.copy(snap.pivot);
            TROCAR_PRESETS[id].defaultDirection.copy(snap.dir);
          }
        }
        updateIncisionMarkerPose('UmbilicalIncision', TROCAR_PRESETS.umbilical.pivotPosition.x, TROCAR_PRESETS.umbilical.pivotPosition.y);
        updateIncisionMarkerPose('SubxiphoidIncision', TROCAR_PRESETS.subxiphoid.pivotPosition.x, TROCAR_PRESETS.subxiphoid.pivotPosition.y);
        updateIncisionMarkerPose('SubcostalIncision', TROCAR_PRESETS.subcostal.pivotPosition.x, TROCAR_PRESETS.subcostal.pivotPosition.y);
        updateIncisionMarkerPose('ITTIncision', TROCAR_PRESETS.itt.pivotPosition.x, TROCAR_PRESETS.itt.pivotPosition.y);
        return;
      }

      patientAnatomyGroup.visible = true;
      liverGroup.visible = false;
      couinaud.group.visible = false;
      vesselsGroup.visible = false;
      abdominalDome.visible = false;
      intercostalRibs.visible = false;
      costalMarginLine.visible = false;

      if (context instanceof PatientAnatomyContext) {
        const specs: Array<[Parameters<PatientAnatomyContext['displaySurfacePoints']>[0], number, number, number, number]> = [
          ['liver', 0xf37b62, 4.0, 0.36, 2.4],
          ['portal_vein', 0xab47bc, 2.0, 0.9, 2.8],
          ['hepatic_vein', 0x26c6da, 2.0, 0.9, 2.8],
          ['ivc', 0x1e88e5, 2.0, 0.9, 3.0],
          ['ribs', 0xfbbf24, 2.5, 0.48, 2.5],
        ];
        for (const [name, color, spacing, opacity, size] of specs) {
          const pts = context.displaySurfacePoints(name, Math.max(spacing, context.spacingMm));
          if (!pts.length) continue;
          const geom = new THREE.BufferGeometry().setFromPoints(pts);
          const mat = new THREE.PointsMaterial({ color, size, transparent: true, opacity });
          const cloud = new THREE.Points(geom, mat);
          cloud.name = `MainScene-Patient-${name}`;
          patientAnatomyGroup.add(cloud);
        }
      }

      const patientSkinGeom = buildPatientSkinGeometry(context);
      if (patientSkinGeom) {
        if (skinDome.geometry !== illustrativeSkinGeom) skinDome.geometry.dispose();
        skinDome.geometry = patientSkinGeom;
      }

      // Project standard trocars onto patient's anterior abdominal wall if outside footprint
      const bounds = context.sceneBounds?.();
      if (bounds) {
        const spanX = bounds.maxX - bounds.minX;
        const spanY = bounds.maxY - bounds.minY;
        const targets: Record<string, [number, number]> = {
          umbilical: [bounds.minX + spanX * 0.5, bounds.minY + spanY * 0.25],
          subxiphoid: [bounds.minX + spanX * 0.54, bounds.minY + spanY * 0.72],
          subcostal: [bounds.minX + spanX * 0.28, bounds.minY + spanY * 0.45],
          itt: [bounds.minX + spanX * 0.18, bounds.minY + spanY * 0.68],
        };
        for (const [id, [tx, ty]] of Object.entries(targets)) {
          const snap = defaultTrocarSnapshots.get(id);
          const def = TROCAR_PRESETS[id];
          if (!def || !snap) continue;
          const existing = getAnteriorSkinSurfacePoint(snap.pivot.x, snap.pivot.y, 0);
          const chosen = existing && existing.z >= bounds.minSkinZ ? existing : getAnteriorSkinSurfacePoint(tx, ty, 0);
          if (chosen) {
            def.pivotPosition.copy(chosen);
            const normal = getAnteriorSkinSurfaceNormal(chosen.x, chosen.y);
            if (normal) def.defaultDirection.copy(normal).negate();
          }
        }
      }
      updateIncisionMarkerPose('UmbilicalIncision', TROCAR_PRESETS.umbilical.pivotPosition.x, TROCAR_PRESETS.umbilical.pivotPosition.y);
      updateIncisionMarkerPose('SubxiphoidIncision', TROCAR_PRESETS.subxiphoid.pivotPosition.x, TROCAR_PRESETS.subxiphoid.pivotPosition.y);
      updateIncisionMarkerPose('SubcostalIncision', TROCAR_PRESETS.subcostal.pivotPosition.x, TROCAR_PRESETS.subcostal.pivotPosition.y);
      updateIncisionMarkerPose('ITTIncision', TROCAR_PRESETS.itt.pivotPosition.x, TROCAR_PRESETS.itt.pivotPosition.y);
    };

    return {
      group,
      abdominalDome,
      skinDome,
      skinIncisionMarkers,
      costalMarginLine,
      intercostalRibs,
      landmarks,
      liverGroup,
      patientAnatomyGroup,
      tumorMesh,
      marginMesh,
      vesselsGroup,
      vesselMeshes,
      couinaud,
      updateTumor,
      setVesselAlert,
      setSkinOpacity,
      updatePercutaneousIncision,
      syncPatientAnatomy,
      setCouinaudVisible: (visible: boolean) => couinaud.setVisible(visible)
    };
  }
}
