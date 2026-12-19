/** @import { AuraConfig, AuraConfigWithRadius } from "../../data/aura.mjs" */
/** @import { AuraGeometry } from "./geometry/index.mjs" */
import { MODULE_NAME, SQUARE_GRID_MODE_SETTING } from "../../consts.mjs";
import { auraDefaults, auraVisibilityDefaults } from "../../data/aura.mjs";
import { PolygonGraphic } from "../../shared/pixi/polygon-graphic.mjs";
import { shouldBatchWreckFill } from "../../system-integrations/lancer.mjs";
import { isAuraClientHidden } from "../../utils/client-aura-visibility.mjs";
import { clipAuraAgainstTerrain, isPointInsideAnyBlocker } from "../../utils/elevation-aware.mjs";
import { pickProperties } from "../../utils/misc-utils.mjs";
import { GridlessAuraGeometry, HexagonalAuraGeometry, SquareAuraGeometry } from "./geometry/index.mjs";
import { isKeyPressed } from "../../main.mjs";

/**
 * Class that manages a single aura.
 */
export class Aura {

	/** @type {Token} */
	#token;

	/** @type {AuraConfig} */
	#config;

	/** @type {number | undefined} */
	#radius;

	/** @type {number | undefined} */
	#innerRadius;

	#isVisible = false;

	/** Hide this aura while UnifiedAuraGroup renders the merged shape, to avoid double-drawing. */
	#suppressed = false;

	/**
	 * THT terrain blockers from the last redraw. Empty when elevationAware is off or no terrain
	 * is in range. UnifiedAuraGroup reads this to clip the merged shape against the same terrain.
	 * @type {Array<any>}
	 */
	#blockers = [];

	/** @type {PolygonGraphic} */
	#graphics;

	/**
	 * The geometry of the aura, relative to the token position.
	 * Will be null if there is no valid geometry.
	 * @type {AuraGeometry | null}
	 */
	#geometry = null;

	/**
	 * The inner geometry of the aura (its hole), relative to the token position.
	 * Will be null if there is no hole.
	 * @type {AuraGeometry | null}
	 */
	#innerGeometry = null;

	#boundTick;

	/** @param {Token} token */
	constructor(token) {
		this.#token = token;
		this.#graphics = new PolygonGraphic();
		this.#graphics.sortLayer = 690; // Render just below tokens
		this.#boundTick = this.#graphics.tick.bind(this.#graphics);
	}

	get graphics() {
		return this.#graphics;
	}

	get config() {
		return this.#config;
	}

	get geometry() {
		return this.#geometry;
	}

	get innerGeometry() {
		return this.#innerGeometry;
	}

	get isVisible() {
		return this.#isVisible;
	}

	/** THT terrain blockers from the last redraw. Used by UnifiedAuraGroup to clip the merged shape. */
	get blockers() {
		return this.#blockers;
	}

	set suppressed(value) {
		this.#suppressed = !!value;
		this.updateVisibility();
	}

	/**
	 * Outer path in world coords, before any elevationAware terrain clip. Two clipped auras of
	 * the same group can still merge visually because the union runs on the raw shapes.
	 * @yields {{ type: string; x: number; y: number; tx?: number; ty?: number; r?: number }}
	 */
	*getWorldPath() {
		if (!this.#geometry) return;
		const ox = this.#graphics.x;
		const oy = this.#graphics.y;
		for (const cmd of this.#geometry.getPath()) {
			if (cmd.type === "a")
				yield { type: "a", x: cmd.x + ox, y: cmd.y + oy, tx: cmd.tx + ox, ty: cmd.ty + oy, r: cmd.r };
			else
				yield { type: cmd.type, x: cmd.x + ox, y: cmd.y + oy };
		}
	}

	/**
	 * Inner (hole) path in world coords. Empty when there is no inner radius.
	 * @yields {{ type: string; x: number; y: number; tx?: number; ty?: number; r?: number }}
	 */
	*getInnerWorldPath() {
		if (!this.#innerGeometry) return;
		const ox = this.#graphics.x;
		const oy = this.#graphics.y;
		for (const cmd of this.#innerGeometry.getPath()) {
			if (cmd.type === "a")
				yield { type: "a", x: cmd.x + ox, y: cmd.y + oy, tx: cmd.tx + ox, ty: cmd.ty + oy, r: cmd.r };
			else
				yield { type: cmd.type, x: cmd.x + ox, y: cmd.y + oy };
		}
	}

	/**
	 * Hit-test for UnifiedAuraGroup outline merging. Uses the raw geometry, not the terrain clip.
	 * @param {number} wx
	 * @param {number} wy
	 */
	isWorldPointInside(wx, wy) {
		if (!this.#geometry?._isPointInside) return false;
		const lx = wx - this.#graphics.x;
		const ly = wy - this.#graphics.y;
		if (!this.#geometry._isPointInside(lx, ly)) return false;
		// Inside the hole = not filled.
		if (this.#innerGeometry?._isPointInside?.(lx, ly)) return false;
		return true;
	}

	/**
	 * Like isWorldPointInside, but applies the elevationAware terrain clip and vertical band.
	 * @param {number} wx
	 * @param {number} wy
	 * @param {number | null} [elevation] World elevation to test against the aura's vertical extent.
	 */
	isWorldPointInsideClipped(wx, wy, elevation = null) {
		if (!this.isWorldPointInside(wx, wy)) return false;
		if (this.#config?.elevationAware) {
			if (isPointInsideAnyBlocker(wx, wy, this.#blockers)) return false;
			if (elevation !== null) {
				const sourceElev = this.#token?.document?.elevation ?? 0;
				const radius = this.#radius ?? 0;
				if (elevation < sourceElev || elevation > sourceElev + radius) return false;
			}
		}
		return true;
	}

	/**
	 * Updates this aura graphic, and redraws it if required.
	 * @param {AuraConfigWithRadius} config
	 * @param {Object} [options]
	 * @param {Record<string, any>} [options.tokenDelta] If provided, uses the properties from this instead of the token
	 * @param {boolean} [options.force] Force a redraw, even if no aura properties have changed.
	 * @returns {boolean} `true` if the something has changed, `false` if nothing has changed.
	*/
	update(config, { tokenDelta, force = false } = {}) {
		const movedWithElevAware = config?.elevationAware && tokenDelta && (
			"x" in tokenDelta ||
			"y" in tokenDelta ||
			"elevation" in tokenDelta
		);
		const shouldRedraw = force ||
			movedWithElevAware ||
			!foundry.utils.objectsEqual(this.#config, config) ||
			this.#radius !== config.radiusCalculated ||
			this.#innerRadius !== config.innerRadiusCalculated ||
			(!!tokenDelta && (
				"width" in tokenDelta ||
				"height" in tokenDelta ||
				"hexagonalShape" in tokenDelta
			));

		this.#config = config;
		this.#radius = config.radiusCalculated;
		this.#innerRadius = config.innerRadiusCalculated;

		const positionChanged = this.updatePosition({ tokenDelta });

		// If a relevant property has changed, do a redraw
		if ((shouldRedraw || force) && config?.enabled !== false) {
			const { width, height, hexagonalShape } = pickProperties(["width", "height", "hexagonalShape"], tokenDelta, this.#token.document);
			this.#redraw(width, height, config.radiusCalculated, config.innerRadiusCalculated, hexagonalShape);
		}

		const visibilityChanged = this.updateVisibility();

		return shouldRedraw || positionChanged || visibilityChanged;
	}

	/**
	 * @param {Object} [options]
	 * @param {Record<string, any>} [options.tokenDelta] If provided, uses the properties from this instead of the token
	 * @returns {boolean} `true` if the position has changed, `false` if not.
	 */
	updatePosition({ tokenDelta } = {}) {
		const { x: previousX, y: previousY } = this.graphics;
		const previousElevation = this.#graphics.elevation;

		Object.assign(this.#graphics, this.#getOffset(tokenDelta, this.#token));
		this.#graphics.elevation = tokenDelta?.elevation ?? this.#token.document.elevation;

		const hasChanged = this.#graphics.x !== previousX
			|| this.#graphics.y !== previousY
			|| this.graphics.elevation !== previousElevation;

		// During drag, updatePosition fires every frame but #redraw only runs on doc changes.
		// Re-trigger #redraw for elevationAware auras so the terrain clip follows the preview.
		if (hasChanged && this.#config?.enabled !== false && this.#config?.elevationAware && this.#geometry && typeof this.#radius === "number" && this.#radius >= 0) {
			const { width, height, hexagonalShape } = this.#token.document;
			this.#redraw(width, height, this.#radius, this.#innerRadius, hexagonalShape);
		}

		return hasChanged;
	}

	/** @returns {boolean} `true` if the visibility was changed, `false` if it has not changed. */
	updateVisibility() {
		// Suppressed auras still return isVisible=true so UnifiedAuraGroup (which filters by
		// isVisible) keeps them in the union. Only the alpha hides them while the union renders.
		const wasVisible = this.#isVisible;
		this.#isVisible = this.#getVisibility();
		this.#graphics.alpha = this.#isVisible && !this.#suppressed ? 1 : 0;
		return this.#isVisible !== wasVisible;
	}

	/**
	 * Determines whether the given coordinate is inside this aura or not.
	 * @param {Token} targetToken
	 * @param {Object} [options]
	 * @param {{ x?: number; y?: number; }} [options.sourceTokenPosition] If provided, treats the token that owns the
	 * aura as being at this position. If not provided, falls back to the Token or TokenDocument position.
	 * @param {boolean} [options.useActualSourcePosition] If false (default), uses the position of the token document.
	 * If true, uses the actual position of the token on the canvas.
	 * @param {{ x: number; y: number }} [options.targetTokenPosition] If provided, treats the target token as if it
	 * were at these coordinates instead.
	 */
	isInside(targetToken, { sourceTokenPosition, useActualSourcePosition = false, targetTokenPosition } = {}) {
		if (!this.#geometry) return false;

		// Need to offset by token position, as the geometry is relative to token position, not relative to canvas pos
		const auraOffset = this.#getOffset(sourceTokenPosition, useActualSourcePosition ? this.#token : this.#token.document);

		const inGeometry = this.#geometry.isInside(targetToken, { auraOffset, tokenAltPosition: targetTokenPosition, mode: "partial" })
			&& !this.#innerGeometry?.isInside(targetToken, { auraOffset, tokenAltPosition: targetTokenPosition, mode: "total" });
		if (!inGeometry) return false;

		if (this.#config?.elevationAware) {
			const sourceElev = this.#token?.document?.elevation ?? 0;
			const targetElev = targetToken?.document?.elevation ?? 0;
			const radius = this.#radius ?? 0;
			if (targetElev < sourceElev || targetElev > sourceElev + radius) return false;
		}

		return true;
	}

	getSceneBounds({ sourceTokenPosition, useActualSourcePosition = false } = {}) {
		if (!this.#geometry) return null;
		const { x, y } = this.#getOffset(sourceTokenPosition, useActualSourcePosition ? this.#token : this.#token.document);
		const bounds = this.#geometry.bounds;
		return new PIXI.Rectangle(x + bounds.x, y + bounds.y, bounds.width, bounds.height);
	}

	destroy(...args) {
		canvas.app.ticker.remove(this.#boundTick);
		this.#graphics.destroy(...args);
	}

	/**
	 * @param {number} width
	 * @param {number} height
	 * @param {number} radius
	 * @param {number} innerRadius
	 * @param {number} hexagonalShape
	 */
	async #redraw(width, height, radius, innerRadius, hexagonalShape) {
		const auraConfig = { ...auraDefaults(), ...this.#config };

		// If there is a positional offset (i.e. aura is non-central), then use 0 as the effective token width/height.
		if (this.#getPositionOffset()) {
			width = 0;
			height = 0;
		} else {
			width ??= this.#token.document.width;
			height ??= this.#token.document.height;
		}

		hexagonalShape ??= this.#token.document.hexagonalShape;

		// Auras with negative radii are not rendered, neither are those where the innerRadius >= radius.
		if (typeof radius !== "number" || radius < 0 || (typeof innerRadius === "number" && innerRadius >= radius)) {
			this.#graphics.clear();
			this.#geometry = null;
			this.#innerGeometry = null;
			return;
		}

		// Set an upper limit for radius.
		// This is fairly arbitrary, but if it's too high, the browser can crash trying to generate geometry.
		radius = Math.min(radius, 1000);

		this.#geometry = createGeometry(radius);
		this.#innerGeometry = typeof innerRadius === "number" && innerRadius >= 0
			? createGeometry(innerRadius)
			: null;

		if (!this.#geometry) {
			this.#graphics.clear();
			return;
		}

		// Load the texture BEFORE clearing, otherwise there's a noticable flash every time something is changed.
		const texture = auraConfig.fillType === CONST.DRAWING_FILL_TYPES.PATTERN
			? await loadTexture(auraConfig.fillTexture)
			: null;

		let geometryPath = [...this.#geometry.getPath()];
		let holeGeometries = this.#innerGeometry ? [[...this.#innerGeometry.getPath()]] : [];

		const radiusOffsetPx = auraConfig.radiusOffset ?? 0;
		if (radiusOffsetPx !== 0) {
			geometryPath = _offsetPath(geometryPath, radiusOffsetPx);
			holeGeometries = holeGeometries.map(h => _offsetPath(h, -radiusOffsetPx));
		}

		// elevationAware: cull this aura's local rendering against THT terrain.
		// getWorldPath stays unclipped so UnifiedAuraGroup can union same-name auras even when
		// each is locally culled. The blockers are exposed so the merged shape uses the same set.
		this.#blockers = [];
		if (auraConfig.elevationAware) {
			if (!this.#graphics) return;
			const innerPath = this.#innerGeometry ? [...this.#innerGeometry.getPath()] : null;
			const originTopLeft = { x: this.#graphics.x, y: this.#graphics.y };
			const clipped = clipAuraAgainstTerrain(geometryPath, this.#token, originTopLeft, radius, null, innerPath);
			if (clipped) {
				geometryPath = clipped.outers.flat();
				holeGeometries.length = 0;
				for (const hole of clipped.holes) holeGeometries.push(hole);
				this.#blockers = clipped.blockers ?? [];
			}
		}

		this.#graphics.update(
			{
				lineType: auraConfig.lineType,
				lineWidth: auraConfig.lineWidth,
				lineColor: Color.from(auraConfig.lineColor),
				lineColorAnimation: auraConfig.lineColorAnimation,
				lineOpacity: auraConfig.lineOpacity,
				lineDashSize: auraConfig.lineDashSize,
				lineGapSize: auraConfig.lineGapSize,
				lineDashOffsetAnimation: auraConfig.lineDashOffsetAnimation,
				fillType: auraConfig.fillType,
				fillColor: Color.from(auraConfig.fillColor),
				fillColorAnimation: auraConfig.fillColorAnimation,
				fillOpacity: auraConfig.fillOpacity,
				fillTexture: texture,
				batchAnimatedFill: shouldBatchWreckFill(auraConfig),
				fillTextureOffset: auraConfig.fillTextureOffset,
				fillTextureOffsetAnimation: auraConfig.fillTextureOffsetAnimation,
				fillTextureScale: auraConfig.fillTextureScale
			},
			geometryPath,
			holeGeometries,
			this.#geometry.bounds
		);

		canvas.app.ticker.remove(this.#boundTick);
		canvas.app.ticker.add(this.#boundTick);

		/**
		 * Creates a geometry of the specified radius for the current grid type and scoped token size/shape.
		 * @param {number} r
		 */
		function createGeometry(r) {
			switch (canvas.grid.type) {
				case CONST.GRID_TYPES.GRIDLESS:
					return new GridlessAuraGeometry(width, height, r, canvas.grid.size);

				case CONST.GRID_TYPES.SQUARE:
					return new SquareAuraGeometry(
						width,
						height,
						r,
						game.settings.get(MODULE_NAME, SQUARE_GRID_MODE_SETTING),
						canvas.grid.size
					);

				default: // hexagonal
					return new HexagonalAuraGeometry(
						width,
						height,
						r,
						hexagonalShape,
						[CONST.GRID_TYPES.HEXEVENQ, CONST.GRID_TYPES.HEXODDQ].includes(canvas.grid.type),
						canvas.grid.size
					);
			}
		}
	}

	/**
	 * Gets the render offset for the aura graphics.
	 * Will use the first X and Y positions found in the positions array as the token's current position.
	 * @param {...{ x?: number; y?: number; }?} positions
	 */
	#getOffset(...positions) {
		/** @type {{ x: number; y: number }} */
		let { x, y } = pickProperties(["x", "y"], ...positions);

		if ((x === 0 || x === undefined) && (y === 0 || y === undefined)) {
			const doc = this.#token?.document;
			if (doc && (doc.x || doc.y)) {
				x = doc.x;
				y = doc.y;
			}
		}

		// If the token has a size of < 1 on a non-gridless scen), then we need to snap the aura to the nearest grid cell
		const { width, height } = this.#token.document;
		if ((width < 1 || height < 1) && canvas.grid.type !== CONST.GRID_TYPES.GRIDLESS) {
			const gridCoords = canvas.grid.getOffset({
				x: x + (this.#token.w / 2),
				y: y + (this.#token.h / 2)
			});

			({ x, y } = canvas.grid.getTopLeftPoint(gridCoords));
		}

		// If the position of the aura is non-central, then apply the relevant offset
		const positionOffset = this.#getPositionOffset();
		if (positionOffset !== undefined) {
			x += Math.max(width, 1) * positionOffset.x * canvas.grid.sizeX;
			y += Math.max(height, 1) * positionOffset.y * canvas.grid.sizeY;
		}

		return { x, y };
	}

	/** Gets the x and y offset as determined by the "position" config alone. */
	#getPositionOffset() {
		if (canvas.grid.type !== CONST.GRID_TYPES.SQUARE)
			return;

		const position = this.#config.position;
		switch (position) {
			case "TOP_LEFT": return { x: 0, y: 0 };
			case "TOP_RIGHT": return { x: 1, y: 0 };
			case "BOTTOM_RIGHT": return { x: 1, y: 1 };
			case "BOTTOM_LEFT": return { x: 0, y: 1 };
		}
	}

	/**
	 * Determines whether this aura should be visible, based on it's config and assigned token.
	 */
	#getVisibility() {
		if (!this.#token.visible || this.#token.hasPreview || !this.#config.enabled) {
			return false;
		}

		if (isAuraClientHidden(this.#config.id, this.#config)) return false;

		// "Only Enabled in Combat" gate: hide when there's no active combat
		// (active = combat exists for this scene, started or not)
		if (this.#config.onlyEnabledInCombat && !game.combat) {
			return false;
		}

		// keyPressMode gates visibility on a held key (e.g. hold Alt to reveal).
		// ONLY_WHEN_PRESSED: the key is the sole gate. ALSO_WHEN_PRESSED: key OR the normal matrix.
		const keyPressMode = this.#config.keyPressMode ?? "DISABLED";
		if (keyPressMode === "ONLY_WHEN_PRESSED")
			return isKeyPressed(this.#config.keyToPress ?? "AltLeft");

		const matrixVisible = this.#getMatrixVisibility();
		if (keyPressMode === "ALSO_WHEN_PRESSED")
			return matrixVisible || isKeyPressed(this.#config.keyToPress ?? "AltLeft");

		return matrixVisible;
	}

	/**
	 * Visibility from the owner/non-owner state matrix (hover/controlled/dragging/targeted/turn),
	 * independent of the key-press gate.
	 */
	#getMatrixVisibility() {
		// Determine the visibility based on either ownerVisibility or nonOwnerVisibility, depending on the
		// user's relationship to the token.
		//
		// For all flags other than default (e.g. targeted, hovered, etc.), we see if any of them are relevant now.
		// If any of the relevant ones are true, then the aura should be visible (OR logic).
		// Otherwise, if there are no relevant states (i.e. the token is not targeted AND not hovered, etc.) then use
		// the default visibility.
		// We use mergeObject so that if new states are added in future, they have their defaults handled correctly.
		const visibility = foundry.utils.mergeObject(
			auraVisibilityDefaults,
			this.#token.isOwner ? this.#config.ownerVisibility : this.#config.nonOwnerVisibility,
			{ inplace: false }
		);

		let hasRelevantNonDefaultState = false;

		if (this.#token.hover) {
			if (visibility.hovered) return true;
			hasRelevantNonDefaultState = true;
		}

		if (this.#token.controlled) {
			if (visibility.controlled) return true;
			hasRelevantNonDefaultState = true;
		}

		if (this.#token.isPreview) {
			if (visibility.dragging) return true;
			hasRelevantNonDefaultState = true;
		}

		if (this.#token.isTargeted) {
			if (visibility.targeted) return true;
			hasRelevantNonDefaultState = true;
		}

		if (this.#token.inCombat && this.#token.combatant?.combat?.current?.tokenId === this.#token.id) {
			if (visibility.turn) return true;
			hasRelevantNonDefaultState = true;
		}

		return !hasRelevantNonDefaultState && visibility.default;
	}
}

const _OFFSET_SCALE = 100;

function _offsetPath(path, deltaPx) {
	if (typeof ClipperLib === "undefined" || !path?.length) return path;
	const poly = [];
	for (const cmd of path) {
		if (cmd.type === "m" && poly.length) break;
		if (cmd.type === "m" || cmd.type === "l" || cmd.type === "a")
			poly.push({ X: Math.round(cmd.x * _OFFSET_SCALE), Y: Math.round(cmd.y * _OFFSET_SCALE) });
	}
	if (poly.length < 3) return path;
	try {
		const co = new ClipperLib.ClipperOffset();
		co.AddPath(poly, ClipperLib.JoinType.jtRound, ClipperLib.EndType.etClosedPolygon);
		const out = new ClipperLib.Paths();
		co.Execute(out, deltaPx * _OFFSET_SCALE);
		if (!out.length) return path;
		const result = [];
		for (const p of out) {
			if (p.length < 3) continue;
			result.push({ type: "m", x: p[0].X / _OFFSET_SCALE, y: p[0].Y / _OFFSET_SCALE });
			for (let i = 1; i < p.length; i++)
				result.push({ type: "l", x: p[i].X / _OFFSET_SCALE, y: p[i].Y / _OFFSET_SCALE });
			result.push({ type: "l", x: p[0].X / _OFFSET_SCALE, y: p[0].Y / _OFFSET_SCALE });
		}
		return result.length ? result : path;
	} catch {
		return path;
	}
}
